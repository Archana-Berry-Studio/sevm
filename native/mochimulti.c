/*
 * mochimulti.c — MochiBerry native plugin: multicore worker threads,
 * blocking / non-blocking IO, and an OS-controller-grade resource governor.
 *
 * WHY THIS EXISTS
 * ---------------
 * The engine shipped only blocking IO (mochifs is 100% fopen/fread/fwrite),
 * a Worker primitive with no lifecycle control, and *empty* node:os shims
 * (cpus() = [], availableParallelism() = 1, totalmem() = 0). Applications
 * therefore had no way to say "run this on N cores", no way to await an IO
 * op without stalling the single JS thread, and no way to stop a runaway
 * worker. This module adds that surface, with limits enforced as tightly as
 * the host OS allows (fail-closed codes, never silently succeed):
 *
 *   WLE  Worker Limit Exceeded
 *   TLE  Thread Limit Exceeded
 *   CLE  Context Limit Exceeded
 *   MxLE Mutex Limit Exceeded
 *   MLE  Message Limit Exceeded
 *   IOLE IO Job Limit Exceeded
 *   WKE  Worker Killed (budget / timeout / revoke)
 *   REV  Access revoked
 *
 * ARCHITECTURE (the honest part)
 * ------------------------------
 * One MBJSRuntime per OS thread. A MBJSValue never crosses a thread
 * boundary: worker<->parent traffic is JSON text, and the parent only ever
 * touches its own context. Every allocation is accounted in a registry that
 * is consulted *before* the allocation happens, so a limit rejection is a
 * refund, not a rollback.
 *
 * BUILD / LOAD RULES (unchanged from mbjs_runtime.h)
 * --------------------------------------------------
 *   - do NOT link mbjs.exe / libmbjs.a into this DLL (ERROR 126);
 *   - resolve every engine symbol from the host image at load time (below);
 *   - a C function that throws MUST return MBJS_EXCEPTION.
 */
#include "mbjs.h"
#include "mbjs_runtime.h"

#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <stdint.h>

#ifdef _WIN32
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  include <windows.h>
#  include <process.h>
#else
#  include <pthread.h>
#  include <unistd.h>
#  include <time.h>
#  include <sys/utsname.h>
#  include <sys/resource.h>
#endif

#define MM_NAME    "mochimulti"
#define MM_VERSION "0.1.0"

/* ------------------------------------------------------------------ */
/* capacity: hard upper bounds of the registries themselves            */
/* ------------------------------------------------------------------ */
#define MM_MAX_WORKERS     12
#define MM_MAX_CONTEXTS    24
#define MM_MAX_LOCKS       16
#define MM_MAILBOX        128
#define MM_GLOBAL_MAX     128
#define MM_GLOBAL_BUCKET  128
#define MM_IOQUEUE         64
#define MM_INBOX          256

#if defined(_WIN32) && !defined(__MINGW32__)
#  define MM_TLS __declspec(thread)
#else
#  define MM_TLS __thread
#endif

/* optional stderr trace for the worker path (build with -DMM_TRACE) */
#ifdef MM_TRACE
#  define MM_T(...) do { fprintf(stderr, "mm: " __VA_ARGS__); fflush(stderr); } while (0)
#else
#  define MM_T(...) do { } while (0)
#endif

/* ------------------------------------------------------------------ */
/* small dynamic string builder (JSON output)                          */
/* ------------------------------------------------------------------ */
typedef struct { char *p; size_t len, cap; int oom; } mm_sb;

static void mm_sb_init(mm_sb *b) { b->p = NULL; b->len = 0; b->cap = 0; b->oom = 0; }
static void mm_sb_free(mm_sb *b) { free(b->p); b->p = NULL; b->len = b->cap = 0; }

static void mm_sb_reserve(mm_sb *b, size_t extra)
{
    if (b->oom) return;
    if (b->len + extra + 1 <= b->cap) return;
    {
        size_t cap = b->cap ? b->cap : 256;
        char *np;
        while (cap < b->len + extra + 1) cap *= 2;
        np = (char *)realloc(b->p, cap);
        if (!np) { b->oom = 1; return; }
        b->p = np;
        b->cap = cap;
    }
}

static void mm_sb_add(mm_sb *b, const char *s)
{
    size_t n;
    if (!s) return;
    n = strlen(s);
    mm_sb_reserve(b, n);
    if (b->oom) return;
    memcpy(b->p + b->len, s, n);
    b->len += n;
    b->p[b->len] = '\0';
}

static void mm_sb_addf(mm_sb *b, const char *fmt, ...)
{
    char tmp[512];
    va_list ap;
    int n;
    if (b->oom) return;
    va_start(ap, fmt);
    n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0) { b->oom = 1; return; }
    if ((size_t)n < sizeof(tmp)) { mm_sb_add(b, tmp); return; }
    {
        char *big = (char *)malloc((size_t)n + 1);
        if (!big) { b->oom = 1; return; }
        va_start(ap, fmt);
        vsnprintf(big, (size_t)n + 1, fmt, ap);
        va_end(ap);
        mm_sb_add(b, big);
        free(big);
    }
}

static void mm_sb_jstr(mm_sb *b, const char *s)
{
    if (!s) { mm_sb_add(b, "null"); return; }
    mm_sb_add(b, "\"");
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"') mm_sb_add(b, "\\\"");
        else if (c == '\\') mm_sb_add(b, "\\\\");
        else if (c == '\n') mm_sb_add(b, "\\n");
        else if (c == '\r') mm_sb_add(b, "\\r");
        else if (c == '\t') mm_sb_add(b, "\\t");
        else if (c < 0x20) mm_sb_addf(b, "\\u%04x", (unsigned)c);
        else { char ch[2] = { (char)c, 0 }; mm_sb_add(b, ch); }
    }
    mm_sb_add(b, "\"");
}

/* ------------------------------------------------------------------ */
/* thread / event / lock primitives                                    */
/* ------------------------------------------------------------------ */
#ifdef _WIN32
typedef HANDLE mm_thread;
typedef HANDLE mm_event;
typedef CRITICAL_SECTION mm_mutex;
typedef SRWLOCK mm_rwlock;

static uint64_t mm_now_ms(void) { return (uint64_t)GetTickCount64(); }
static uint64_t mm_now_us(void) { return (uint64_t)(GetTickCount64() * 1000ULL); }
static void mm_sleep_ms(int ms) { Sleep((DWORD)ms); }

static void mm_mutex_init(mm_mutex *m) { InitializeCriticalSection(m); }
static void mm_mutex_destroy(mm_mutex *m) { DeleteCriticalSection(m); }
static void mm_mutex_enter(mm_mutex *m) { EnterCriticalSection(m); }
static void mm_mutex_leave(mm_mutex *m) { LeaveCriticalSection(m); }
/* try-lock: used as a safety probe before a hard kill. TerminateThread() on a
 * thread that holds g_lock would deadlock the whole governor, so the caller
 * must first prove that lock is free. Returns 1 when taken. */
static int mm_mutex_try(mm_mutex *m)
{
#ifdef _WIN32
    return TryEnterCriticalSection(m) ? 1 : 0;
#else
    return pthread_mutex_trylock(m) == 0 ? 1 : 0;
#endif
}
static void mm_rw_init(mm_rwlock *l) { InitializeSRWLock(l); }
static void mm_rw_read_enter(mm_rwlock *l) { AcquireSRWLockShared(l); }
static void mm_rw_read_leave(mm_rwlock *l) { ReleaseSRWLockShared(l); }
static void mm_rw_write_enter(mm_rwlock *l) { AcquireSRWLockExclusive(l); }
static void mm_rw_write_leave(mm_rwlock *l) { ReleaseSRWLockExclusive(l); }

static mm_event mm_event_new(void) { return CreateEventA(NULL, FALSE, FALSE, NULL); }
static void mm_event_set(mm_event e) { SetEvent(e); }
/* returns 0 when signalled, 1 on timeout, -1 on error */
static int mm_event_wait(mm_event e, int ms)
{
    DWORD r = WaitForSingleObject(e, ms < 0 ? INFINITE : (DWORD)ms);
    if (r == WAIT_OBJECT_0) return 0;
    if (r == WAIT_TIMEOUT) return 1;
    return -1;
}
static void mm_event_destroy(mm_event e) { CloseHandle(e); }

static mm_thread mm_thread_start(unsigned (__stdcall *fn)(void *), void *arg)
{ return (mm_thread)_beginthreadex(NULL, 0, fn, arg, 0, NULL); }
static int mm_thread_alive(mm_thread t) { return t && t != INVALID_HANDLE_VALUE; }
static void mm_thread_wait(mm_thread t, int ms)
{
    if (mm_thread_alive(t)) WaitForSingleObject(t, (DWORD)ms);
}
static void mm_thread_close(mm_thread t)
{
    if (mm_thread_alive(t)) CloseHandle(t);
}
static void mm_thread_kill_hard(mm_thread t) { TerminateThread(t, (DWORD)1); }
static unsigned mm_thread_id(void) { return (unsigned)GetCurrentThreadId(); }
static int mm_cpu_count(void)
{
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    return (int)si.dwNumberOfProcessors;
}
static uint64_t mm_phys_mem(void)
{
    MEMORYSTATUSEX ms;
    ms.dwLength = sizeof(ms);
    if (!GlobalMemoryStatusEx(&ms)) return 0;
    return (uint64_t)ms.ullTotalPhys;
}
static uint64_t mm_avail_mem(void)
{
    MEMORYSTATUSEX ms;
    ms.dwLength = sizeof(ms);
    if (!GlobalMemoryStatusEx(&ms)) return 0;
    return (uint64_t)ms.ullAvailPhys;
}
#else
/* POSIX: compiled, not exercised on this host. */
typedef pthread_t mm_thread;
typedef struct { pthread_mutex_t m; pthread_cond_t c; int flag; } mm_event;
typedef pthread_mutex_t mm_mutex;
typedef pthread_rwlock_t mm_rwlock;

static uint64_t mm_now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}
static uint64_t mm_now_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000ULL);
}
static void mm_sleep_ms(int ms) { struct timespec ts; ts.tv_sec = ms/1000; ts.tv_nsec=(long)(ms%1000)*1000000L; nanosleep(&ts, NULL); }
static void mm_mutex_init(mm_mutex *m) { pthread_mutex_init(m, NULL); }
static void mm_mutex_destroy(mm_mutex *m) { pthread_mutex_destroy(m); }
static void mm_mutex_enter(mm_mutex *m) { pthread_mutex_lock(m); }
static void mm_mutex_leave(mm_mutex *m) { pthread_mutex_unlock(m); }
static void mm_rw_init(mm_rwlock *l) { pthread_rwlock_init(l, NULL); }
static void mm_rw_read_enter(mm_rwlock *l) { pthread_rwlock_rdlock(l); }
static void mm_rw_read_leave(mm_rwlock *l) { pthread_rwlock_unlock(l); }
static void mm_rw_write_enter(mm_rwlock *l) { pthread_rwlock_wrlock(l); }
static void mm_rw_write_leave(mm_rwlock *l) { pthread_rwlock_unlock(l); }
static mm_event mm_event_new(void)
{
    mm_event *e = (mm_event *)calloc(1, sizeof(mm_event));
    if (!e) return NULL;
    pthread_mutex_init(&e->m, NULL);
    pthread_cond_init(&e->c, NULL);
    return e;
}
static void mm_event_set(mm_event e) { pthread_mutex_lock(&e->m); e->flag = 1; pthread_cond_signal(&e->c); pthread_mutex_unlock(&e->m); }
static int mm_event_wait(mm_event e, int ms)
{
    int rc = 1;
    pthread_mutex_lock(&e->m);
    if (!e->flag) {
        if (ms < 0) { pthread_cond_wait(&e->c, &e->m); rc = 0; }
        else {
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += ms / 1000;
            ts.tv_nsec += (long)(ms % 1000) * 1000000L;
            if (ts.tv_nsec > 999999999L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
            if (pthread_cond_timedwait(&e->c, &e->m, &ts) == 0) rc = 0;
        }
    } else rc = 0;
    e->flag = 0;
    pthread_mutex_unlock(&e->m);
    return rc;
}
static void mm_event_destroy(mm_event e) { pthread_mutex_destroy(&e->m); pthread_cond_destroy(&e->c); free(e); }
typedef void *(*mm_thread_fn)(void *);
static mm_thread mm_thread_start(mm_thread_fn fn, void *arg)
{
    pthread_t t;
    if (pthread_create(&t, NULL, fn, arg) != 0) return (mm_thread)0;
    return t;
}
static int mm_thread_alive(mm_thread t) { return t != 0; }
static void mm_thread_wait(mm_thread t, int ms) { (void)ms; if (mm_thread_alive(t)) pthread_join(t, NULL); }
static void mm_thread_close(mm_thread t) { (void)t; }
static void mm_thread_kill_hard(mm_thread t) { if (mm_thread_alive(t)) pthread_cancel(t); }
static unsigned mm_thread_id(void) { return (unsigned)pthread_self(); }
static int mm_cpu_count(void)
{
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    return n > 0 ? (int)n : 1;
}
static uint64_t mm_phys_mem(void)
{
    uint64_t pages = (uint64_t)sysconf(_SC_PHYS_PAGES);
    uint64_t psz = (uint64_t)sysconf(_SC_PAGE_SIZE);
    return pages * psz;
}
static uint64_t mm_avail_mem(void)
{
    uint64_t pages = (uint64_t)sysconf(_SC_AVPHYS_PAGES);
    uint64_t psz = (uint64_t)sysconf(_SC_PAGE_SIZE);
    return pages * psz;
}
#endif

/* ------------------------------------------------------------------ */
/* resolved engine ABI                                                 */
/* ------------------------------------------------------------------ */
typedef struct {
    MBJSRuntime *(*NewRuntime)(void);
    void (*FreeRuntime)(MBJSRuntime *);
    MBJSContext *(*NewContext)(MBJSRuntime *);
    void (*FreeContext)(MBJSContext *);
    void (*SetMaxStackSize)(MBJSRuntime *, size_t);
    int (*SetMemoryLimit)(MBJSRuntime *, size_t);
    void (*ComputeMemoryUsage)(MBJSRuntime *, MBJSMemoryUsage *);
    MBJSValue (*Eval)(MBJSContext *, const char *, size_t, const char *, int);
    MBJSValue (*EvalFunction)(MBJSContext *, MBJSValue);
    MBJSValue (*GetException)(MBJSContext *);
    bool (*HasException)(MBJSContext *);
    void (*FreeValue)(MBJSContext *, MBJSValue);
    MBJSValue (*DupValue)(MBJSContext *, MBJSValueConst);
    MBJSValue (*NewObject)(MBJSContext *);
    /* MBJS_NewInt32 / MBJS_NewBool / MBJS_NewFloat64 are static inline in
     * mbjs.h, so they are called directly instead of being resolved */
    MBJSValue (*NewStringLen)(MBJSContext *, const char *, size_t);
    MBJSValue (*Throw)(MBJSContext *, MBJSValue);
    MBJSValue (*NewError)(MBJSContext *);
    MBJSValue (*GetGlobalObject)(MBJSContext *);
    int (*SetPropertyStr)(MBJSContext *, MBJSValueConst, const char *, MBJSValueConst);
    MBJSValue (*GetPropertyStr)(MBJSContext *, MBJSValueConst, const char *);
    MBJSValue (*Call)(MBJSContext *, MBJSValueConst, MBJSValueConst, int, MBJSValueConst *);
    void (*SetModuleLoaderFunc2)(MBJSRuntime *, MBJSModuleNormalizeFunc *, MBJSModuleLoaderFunc2,
                                 MBJSModuleCheckSupportedImportAttributes, void *);
    MBJSModuleDef *(*ModuleLoader)(MBJSContext *, const char *, void *, MBJSValueConst);
    int (*ModuleCheckAttrs)(MBJSContext *, void *, MBJSValueConst);
    int (*NextTick)(MBJSContext *);
    bool (*IsJobPending)(MBJSRuntime *);
    void (*SetContextOpaque)(MBJSContext *, void *);
    /* signature: MBJSModuleDef *mbjs_init_module_std(MBJSContext *ctx,
     * const char *module_name) -- ctx, NOT runtime */
    MBJSModuleDef *(*InitStd)(MBJSContext *, const char *);
    MBJSModuleDef *(*InitOs)(MBJSContext *, const char *);
    int (*StdInitHandlers)(MBJSRuntime *);
    void (*StdFreeHandlers)(MBJSRuntime *);
    /* void mbjs_std_add_helpers(MBJSContext *ctx, int argc, char **argv) */
    /* int mbjs_module_set_import_meta(MBJSContext *, MBJSValue fun,
           bool use_realpath, bool is_main) -- optional but present in the engine */
        int (*SetImportMeta)(MBJSContext *, MBJSValue, bool, bool);
        int (*StdAddHelpers)(MBJSContext *, int, char **);
    int (*StdLoop)(MBJSContext *);
    int (*StdLoopOnce)(MBJSContext *);
    /* MBJSValue mbjs_std_await(MBJSContext *, MBJSValue) */
    MBJSValue (*StdAwait)(MBJSContext *, MBJSValue);
    /* void mbjs_std_dump_error(MBJSContext *) */
    void (*StdDumpError)(MBJSContext *);
    /* NB: MBJS_ToCStringLen2 takes a 4th 'cesu8' bool that mbjs_runtime.h's
     * 3-arg table entry omits, so resolve it here with the true signature. */
    const char *(*ToStr)(MBJSContext *, size_t *, MBJSValueConst, bool);
    MBJSValue (*JSONStringify)(MBJSContext *, MBJSValueConst, MBJSValueConst, MBJSValueConst);
    MBJSValue (*ParseJSON)(MBJSContext *, const char *, size_t, const char *);
    /* property enumeration -- used to reject unknown limit keys */
    int (*GetOwnPropertyNames)(MBJSContext *, MBJSPropertyEnum **, uint32_t *, MBJSValueConst, int);
    void (*FreePropertyEnum)(MBJSContext *, MBJSPropertyEnum *, uint32_t);
    const char *(*AtomToCString)(MBJSContext *, size_t *, MBJSAtom);
    int ready;
} mm_api;

static MBJSRuntime rt;      /* function-pointer table from mbjs_runtime.h */
static mm_api api;

static const char *mm_api_resolve(void)
{
#define MM_SYM(field, name)                                       \
    do {                                                          \
        void *p_ = (void *)mbjs_host_symbol(name);                \
        if (!p_)                                                  \
            return (name);                                        \
        memcpy(&(api.field), &p_, sizeof(p_));                    \
    } while (0)

    MM_SYM(NewRuntime, "MBJS_NewRuntime");
    MM_SYM(FreeRuntime, "MBJS_FreeRuntime");
    MM_SYM(NewContext, "MBJS_NewContext");
    MM_SYM(FreeContext, "MBJS_FreeContext");
    MM_SYM(SetMaxStackSize, "MBJS_SetMaxStackSize");
    MM_SYM(SetMemoryLimit, "MBJS_SetMemoryLimit");
    MM_SYM(ComputeMemoryUsage, "MBJS_ComputeMemoryUsage");
    MM_SYM(Eval, "MBJS_Eval");
    MM_SYM(EvalFunction, "MBJS_EvalFunction");
    MM_SYM(GetException, "MBJS_GetException");
    MM_SYM(HasException, "MBJS_HasException");
    MM_SYM(FreeValue, "MBJS_FreeValue");
    MM_SYM(DupValue, "MBJS_DupValue");
    MM_SYM(NewObject, "MBJS_NewObject");
    MM_SYM(NewStringLen, "MBJS_NewStringLen");
    MM_SYM(Throw, "MBJS_Throw");
    MM_SYM(NewError, "MBJS_NewError");
    MM_SYM(GetGlobalObject, "MBJS_GetGlobalObject");
    MM_SYM(SetPropertyStr, "MBJS_SetPropertyStr");
    MM_SYM(GetPropertyStr, "MBJS_GetPropertyStr");
    MM_SYM(Call, "MBJS_Call");
    MM_SYM(SetModuleLoaderFunc2, "MBJS_SetModuleLoaderFunc2");
    /* optional: the host's own loader, used to delegate unknown specifiers.
       Absent on engines that expose only the builtin loaders. */
    { void *p_ = (void *)mbjs_host_symbol("mbjs_module_loader");
      if (p_) memcpy(&(api.ModuleLoader), &p_, sizeof(p_)); }
    { void *p_ = (void *)mbjs_host_symbol("mbjs_module_check_attributes");
      if (p_) memcpy(&(api.ModuleCheckAttrs), &p_, sizeof(p_)); }
    MM_SYM(IsJobPending, "MBJS_IsJobPending");
    MM_SYM(SetContextOpaque, "MBJS_SetContextOpaque");
    MM_SYM(InitStd, "mbjs_init_module_std");
    MM_SYM(InitOs, "mbjs_init_module_os");
    MM_SYM(StdInitHandlers, "mbjs_std_init_handlers");
    MM_SYM(StdFreeHandlers, "mbjs_std_free_handlers");
    MM_SYM(SetImportMeta, "mbjs_module_set_import_meta");
    MM_SYM(StdAddHelpers, "mbjs_std_add_helpers");
    MM_SYM(StdLoop, "mbjs_std_loop");
    MM_SYM(StdLoopOnce, "mbjs_std_loop_once");
    MM_SYM(StdAwait, "mbjs_std_await");
    MM_SYM(StdDumpError, "mbjs_std_dump_error");
    MM_SYM(JSONStringify, "MBJS_JSONStringify");
    MM_SYM(ParseJSON, "MBJS_ParseJSON");
    /* optional: when present, setLimits rejects unknown keys outright */
    { void *p_ = (void *)mbjs_host_symbol("MBJS_GetOwnPropertyNames");
      if (p_) memcpy(&(api.GetOwnPropertyNames), &p_, sizeof(p_)); }
    { void *p_ = (void *)mbjs_host_symbol("MBJS_FreePropertyEnum");
      if (p_) memcpy(&(api.FreePropertyEnum), &p_, sizeof(p_)); }
    { void *p_ = (void *)mbjs_host_symbol("MBJS_AtomToCStringLen");
      if (p_) memcpy(&(api.AtomToCString), &p_, sizeof(p_)); }
    MM_SYM(ToStr, "MBJS_ToCStringLen2");

#undef MM_SYM
    api.ready = 1;
    return NULL;
}

/* ------------------------------------------------------------------ */
/* registry state                                                      */
/* ------------------------------------------------------------------ */
typedef struct {
    size_t max_threads, max_workers, max_contexts, max_mutexes;
    size_t max_messages, max_io_jobs;
    size_t worker_mem_bytes, worker_stack_bytes;
    size_t worker_timeout_ms, worker_budget_bytes;
    size_t lock_time_limit_us;
    size_t kill_grace_ms;
    int    io_threads;
    int    enabled;
} mm_limits;

typedef struct {
    size_t threads, workers, contexts, mutexes, messages, io_jobs;
} mm_usage;

typedef struct mm_msg { int used; int from; char *json; } mm_msg;

typedef struct {
    int used; char *key; char *json; unsigned long long version, expires_us;
} mm_gval;

typedef struct {
    int used, id, pool;
    volatile int dead;        /* 1 = killed / not usable */
    volatile int revoked;     /* 1 = access revoked */
    volatile int running;      /* 1 = inside dispatch (watchdog datum) */
    volatile int stop;
    int reason;
    char *why;
    uint64_t last_alive_ms;
    uint64_t marked_ms;      /* when the watchdog last flagged this worker */
    uint64_t budget, budget_left, msgs_in, msgs_out, bytes_in, bytes_out;
    size_t mem_now, mem_peak;
    int ctxslot;
    mm_thread thread;
    mm_event wake;
    mm_mutex lock;
    mm_msg inbox[MM_MAILBOX];
    int inbox_count;
    MBJSRuntime *rt;
    MBJSContext *ctx;
    MBJSModuleDef *mod;       /* this worker's own 'mochimulti' module def */
    MBJSValue dispatch;       /* __mm_handle (owned by the worker thread) */
    char *path;
} mm_worker;

typedef struct {
    int used; int kind;       /* 0 = parent, 1 = worker */
    MBJSContext *ctx;
    MBJSRuntime *rt;
    int worker;
    volatile int revoked;
} mm_ctx;

typedef struct {
    int used, id;
    char *name;
    uint64_t time_limit_us;
    volatile int held;
    volatile int revoked;
    int owner;                /* worker id holding it */
    uint64_t waiters, acquisitions, strikes;
} mm_lock;

typedef struct {
    int used, done, canceled, claimed;   /* claimed: the io thread owns this job */
    int op;                   /* 0 = read, 1 = write */
    char *path;
    char *data;
    size_t len;
    long long result;
    char *err;
} mm_iojob;

static mm_mutex g_lock;
static mm_rwlock g_gw;        /* global registry: shared read lock */
static mm_limits g_lim;
static mm_usage g_use;
static mm_worker g_workers[MM_MAX_WORKERS];
static mm_ctx g_ctx[MM_MAX_CONTEXTS];
static mm_lock g_locks[MM_MAX_LOCKS];
static mm_msg g_inbox[MM_INBOX];
static int g_inbox_count;
static mm_gval g_globals[MM_GLOBAL_MAX];
static unsigned long long g_glob_version;
static mm_iojob g_io[MM_IOQUEUE];
static mm_event g_io_wake;
static mm_thread g_io_thread;
static volatile int g_io_stop;
static volatile int g_io_mode;      /* 0 = blocking, 1 = non-blocking */
static volatile long long g_total_ops, g_violations;
static volatile long long g_hard_kills;   /* workers ended with TerminateThread */
static int g_ready;

static MM_TLS int mm_tls_worker;
static MM_TLS MBJSContext *mm_tls_ctx;

/* ------------------------------------------------------------------ */
/* governor helpers                                                    */
/* ------------------------------------------------------------------ */
static void mm_violation(int n) { g_violations += n; }

static MBJSValue mm_throw(MBJSContext *ctx, const char *code, const char *msg)
{
    MBJSValue err;
    char buf[512];
    err = api.NewError(ctx);
    if (api.HasException(ctx)) return MBJS_EXCEPTION;
    snprintf(buf, sizeof(buf), "%s: %s", code, msg ? msg : "limit exceeded");
    api.SetPropertyStr(ctx, err, "code",
        api.NewStringLen(ctx, code, strlen(code)));
    api.SetPropertyStr(ctx, err, "message",
        api.NewStringLen(ctx, buf, strlen(buf)));
    return api.Throw(ctx, err);
}

static void mm_reg_reset(void)
{
    memset(&g_lim, 0, sizeof(g_lim));
    memset(&g_use, 0, sizeof(g_use));
    g_lim.max_threads     = MM_MAX_WORKERS;
    g_lim.max_workers     = MM_MAX_WORKERS;
    g_lim.max_contexts    = MM_MAX_WORKERS * 2;
    g_lim.max_mutexes     = 8;
    g_lim.max_messages    = MM_INBOX;
    g_lim.max_io_jobs     = MM_IOQUEUE;
    g_lim.worker_mem_bytes = 16u * 1024u * 1024u;
    g_lim.worker_stack_bytes = 256u * 1024u;
    g_lim.worker_timeout_ms = 5000;
    g_lim.worker_budget_bytes = 64u * 1024u * 1024u;
    g_lim.lock_time_limit_us = 250000;
    g_lim.kill_grace_ms   = 200;
    g_lim.io_threads      = 1;
    g_lim.enabled         = 1;
}

/* ------------------------------------------------------------------ */
/* global shared context registry (zero-latency read path)             */
/* ------------------------------------------------------------------ */
static unsigned mm_hash(const char *s)
{
    unsigned h = 2166136261u;
    for (; *s; s++) { h ^= (unsigned char)*s; h *= 16777619u; }
    return h;
}

/* returns entry index or -1. Caller must hold the read lock. */
static int mm_glob_find(const char *key)
{
    int slot = (int)(mm_hash(key) % MM_GLOBAL_BUCKET);
    int i;
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        mm_gval *g = &g_globals[(slot + i * 7u) % MM_GLOBAL_MAX];
        if (g->used && strcmp(g->key, key) == 0) {
            return (int)(g - g_globals);
        }
    }
    return -1;
}

/* caller holds at least a read lock */
static int mm_glob_alive(const mm_gval *g)
{
    return g->used && (!g->expires_us || mm_now_us() < g->expires_us);
}

/* caller holds the WRITE lock; frees an expired entry and bumps the version */
static void mm_glob_expire(int i)
{
    free(g_globals[i].key);
    free(g_globals[i].json);
    memset(&g_globals[i], 0, sizeof(g_globals[i]));
    g_glob_version++;
}

static int mm_glob_set(const char *key, const char *json, unsigned long long ttl_us)
{
    int i;
    unsigned long long exp = ttl_us ? (mm_now_us() + ttl_us) : 0;
    if (!key || !*key) return -1;
    if (strlen(key) > 160) return -2;
    mm_rw_write_enter(&g_gw);
    i = mm_glob_find(key);
    if (i >= 0) {
        char *dup = strdup(json ? json : "null");
        if (!dup) { mm_rw_write_leave(&g_gw); return -3; }
        free(g_globals[i].json);
        g_globals[i].json = dup;
        g_globals[i].expires_us = exp;
        g_globals[i].version++;
        g_glob_version++;
        mm_rw_write_leave(&g_gw);
        return 0;
    }
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        if (!g_globals[i].used) break;
    }
    if (i >= MM_GLOBAL_MAX) { mm_rw_write_leave(&g_gw); return -4; }
    g_globals[i].used = 1;
    g_globals[i].key = strdup(key);
    g_globals[i].json = strdup(json ? json : "null");
    g_globals[i].version = 1;
    g_globals[i].expires_us = exp;
    if (!g_globals[i].key || !g_globals[i].json) {
        free(g_globals[i].key); free(g_globals[i].json);
        memset(&g_globals[i], 0, sizeof(g_globals[i]));
        mm_rw_write_leave(&g_gw);
        return -3;
    }
    g_glob_version++;
    mm_rw_write_leave(&g_gw);
    return 0;
}

/* Returns a malloc'd copy or NULL. */
static char *mm_glob_get(const char *key)
{
    int i;
    char *out = NULL;
    if (!key) return NULL;
    mm_rw_read_enter(&g_gw);
    i = mm_glob_find(key);
    if (i >= 0 && mm_glob_alive(&g_globals[i]) && g_globals[i].json)
        out = strdup(g_globals[i].json);
    mm_rw_read_leave(&g_gw);
    if (i >= 0 && !out) {           /* present but expired: reap it */
        mm_rw_write_enter(&g_gw);
        i = mm_glob_find(key);
        if (i >= 0 && !mm_glob_alive(&g_globals[i])) mm_glob_expire(i);
        mm_rw_write_leave(&g_gw);
    }
    return out;
}

static unsigned long long mm_glob_ver(const char *key)
{
    int i;
    unsigned long long v = 0;
    if (!key) return 0;
    mm_rw_read_enter(&g_gw);
    i = mm_glob_find(key);
    if (i >= 0 && mm_glob_alive(&g_globals[i])) v = g_globals[i].version;
    mm_rw_read_leave(&g_gw);
    if (i >= 0 && !v) {             /* expired: reap and report "no value" */
        mm_rw_write_enter(&g_gw);
        i = mm_glob_find(key);
        if (i >= 0 && !mm_glob_alive(&g_globals[i])) mm_glob_expire(i);
        mm_rw_write_leave(&g_gw);
    }
    return v;
}

static int mm_glob_del(const char *key)
{
    int i;
    if (!key) return -1;
    mm_rw_write_enter(&g_gw);
    i = mm_glob_find(key);
    if (i < 0) { mm_rw_write_leave(&g_gw); return -1; }
    free(g_globals[i].key);
    free(g_globals[i].json);
    memset(&g_globals[i], 0, sizeof(g_globals[i]));
    g_glob_version++;
    mm_rw_write_leave(&g_gw);
    return 0;
}

/* ------------------------------------------------------------------ */
/* worker plumbing                                                     */
/* ------------------------------------------------------------------ */
static mm_worker *mm_worker_by_id(int id)
{
    int i;
    for (i = 0; i < MM_MAX_WORKERS; i++)
        if (g_workers[i].used && g_workers[i].id == id) return &g_workers[i];
    return NULL;
}

/* forward decls: the export table lives with the module definition below */
static int mm_mod_init(MBJSContext *ctx, MBJSModuleDef *m);
static const MBJSCFunctionListEntry mm_tab[];
static const int MM_TAB_LEN_CONST;

#define MM_TAB_LEN 39

static MBJSModuleDef *mm_new_cmodule(MBJSContext *ctx, int *fail)
{
    MBJSModuleDef *m = rt.NewCModule(ctx, MM_NAME, mm_mod_init);
    if (!m) { *fail = 1; return NULL; }
    if (rt.AddModuleExportList(ctx, m, mm_tab, MM_TAB_LEN) != 0) { *fail = 1; return NULL; }
    *fail = 0;
    return m;
}

/* ------------------------------------------------------------------ */
/* argument helpers                                                    */
/* ------------------------------------------------------------------ */
static const char *mm_cstr(MBJSContext *ctx, MBJSValueConst v, size_t *len)
{
    size_t n = 0;
    const char *s = api.ToStr(ctx, &n, v, false);
    if (len) *len = n;
    return s;
}

static void mm_freestr(MBJSContext *ctx, const char *s)
{
    if (s) rt.FreeCString(ctx, s);
}

/* read a number out of a MBJSValue.
 * NB: MBJS_VALUE_GET_FLOAT64 only decodes the FLOAT64 tag; an int32 lives in
 * the same union with tag 0, so reading it as a double yields 1e-323 (i.e. 0
 * when truncated). Branch on the tag first. */
static double mm_to_num(MBJSValueConst v)
{
    if (MBJS_VALUE_GET_TAG(v) == MBJS_TAG_FLOAT64)
        return (double)MBJS_VALUE_GET_FLOAT64(v);
    return (double)MBJS_VALUE_GET_INT(v);
}

static int mm_is_num(MBJSValueConst v) { return MBJS_IsNumber(v); }

static int mm_arg_int(MBJSContext *ctx, MBJSValueConst v, int def, int *ok)
{
    (void)ctx;
    if (MBJS_IsUndefined(v)) { *ok = 1; return def; }
    if (!MBJS_IsNumber(v)) { *ok = 0; return def; }
    *ok = 1;
    return (int)mm_to_num(v);
}

static int mm_arg_size(MBJSContext *ctx, MBJSValueConst v, int def, int *ok)
{
    if (MBJS_IsUndefined(v)) { *ok = 1; return def; }
    if (!mm_is_num(v)) { *ok = 0; return def; }
    *ok = 1;
    {
        double d = mm_to_num(v);
        if (d < 0) d = 0;
        if (d > 1073741824.0) d = 1073741824.0;
        return (int)d;
    }
}

/* read obj.field as a size_t, returns 1 when present & numeric */
static int mm_obj_size(MBJSContext *ctx, MBJSValueConst obj, const char *field, size_t *out)
{
    MBJSValue v;
    double d;
    int have = 0;
    v = api.GetPropertyStr(ctx, obj, field);
    if (!api.HasException(ctx) && mm_is_num(v)) {
        d = mm_to_num(v);
        if (d < 0) d = 0;
        *out = (size_t)d;
        have = 1;
    }
    api.FreeValue(ctx, v);
    return have;
}

static int mm_is_limit_key(const char *k)
{
    static const char *known[] = {
        "maxThreads", "maxWorkers", "maxContexts", "maxMutexes", "maxMessages",
        "maxIoJobs", "workerMemBytes", "workerStackBytes", "workerTimeoutMs",
        "workerBudgetBytes", "lockTimeLimitUs", "killGraceMs", "enabled", NULL
    };
    int i;
    for (i = 0; known[i]; i++) if (strcmp(known[i], k) == 0) return 1;
    return 0;
}

/* Strict limit reader: 0 = key absent, 1 = ok, -1 = present but invalid.
 * The old mm_obj_size() swallowed everything: a negative value became 0, a
 * non-number was ignored, and NaN was cast to size_t (undefined behaviour).
 * For a SAFETY limit that is fail-OPEN: a typo in the value silently kept the
 * old limit and the operator believed the limit had changed. */
static int mm_obj_limit(MBJSContext *ctx, MBJSValueConst obj, const char *field,
                        size_t *out)
{
    MBJSValue v = api.GetPropertyStr(ctx, obj, field);
    int rc = 0;
    if (api.HasException(ctx)) { api.FreeValue(ctx, v); return -1; }
    if (MBJS_IsUndefined(v)) { api.FreeValue(ctx, v); return 0; }
    if (!mm_is_num(v)) { api.FreeValue(ctx, v); return -1; }
    {
        double d = mm_to_num(v);
        /* NaN fails (d >= 0); Infinity and absurd sizes are rejected too */
        if (!(d >= 0) || d > 1e15) { api.FreeValue(ctx, v); return -1; }
        *out = (size_t)d;
        rc = 1;
    }
    api.FreeValue(ctx, v);
    return rc;
}

static int mm_obj_str(MBJSContext *ctx, MBJSValueConst obj, const char *field,
                      const char **out, size_t *len)
{
    MBJSValue v = api.GetPropertyStr(ctx, obj, field);
    const char *s = NULL;
    if (api.HasException(ctx)) return 0;
    if (MBJS_IsString(v)) {
        size_t n = 0;
        s = api.ToStr(ctx, &n, v, false);
        if (s) { *out = s; if (len) *len = n; api.FreeValue(ctx, v); return 1; }
    }
    api.FreeValue(ctx, v);
    return 0;
}

static MBJSValue mm_str(MBJSContext *ctx, const char *s)
{
    return api.NewStringLen(ctx, s, s ? strlen(s) : 0);
}

static MBJSValue mm_i(MBJSContext *ctx, int x)
{
    return MBJS_NewInt32(ctx, (int32_t)x);
}

static MBJSValue mm_d(MBJSContext *ctx, double x)
{
    return MBJS_NewFloat64(ctx, x);
}

/* ------------------------------------------------------------------ */
/* base64                                                              */
/* ------------------------------------------------------------------ */
static const char mm_b64tab[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *mm_b64_encode(const unsigned char *data, size_t len)
{
    size_t olen = ((len + 2) / 3) * 4;
    char *out = (char *)malloc(olen + 1);
    size_t i, o = 0;
    if (!out) return NULL;
    for (i = 0; i + 2 < len; i += 3) {
        unsigned v = ((unsigned)data[i] << 16) | ((unsigned)data[i + 1] << 8) | data[i + 2];
        out[o++] = mm_b64tab[(v >> 18) & 63];
        out[o++] = mm_b64tab[(v >> 12) & 63];
        out[o++] = mm_b64tab[(v >> 6) & 63];
        out[o++] = mm_b64tab[v & 63];
    }
    if (i + 1 == len) {
        unsigned v = (unsigned)data[i] << 16;
        out[o++] = mm_b64tab[(v >> 18) & 63];
        out[o++] = mm_b64tab[(v >> 12) & 63];
        out[o++] = '=';
        out[o++] = '=';
    } else if (i < len) {
        unsigned v = ((unsigned)data[i] << 16) | ((unsigned)data[i + 1] << 8);
        out[o++] = mm_b64tab[(v >> 18) & 63];
        out[o++] = mm_b64tab[(v >> 12) & 63];
        out[o++] = mm_b64tab[(v >> 6) & 63];
        out[o++] = '=';
    }
    out[o] = '\0';
    return out;
}

static int mm_b64_val(int c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static unsigned char *mm_b64_decode(const char *s, size_t *outlen)
{
    size_t n = strlen(s), i, o = 0;
    unsigned char *out;
    int quad[4], qi = 0;
    if (n % 4) return NULL;
    out = (unsigned char *)malloc(n / 4 * 3 + 1);
    if (!out) return NULL;
    for (i = 0; i < n; i++) {
        if (s[i] == '=') break;
        {
            int v = mm_b64_val((unsigned char)s[i]);
            if (v < 0) { free(out); return NULL; }
            quad[qi++] = v;
            if (qi == 4) {
                out[o++] = (unsigned char)((quad[0] << 2) | (quad[1] >> 4));
                out[o++] = (unsigned char)((quad[1] << 4) | (quad[2] >> 2));
                out[o++] = (unsigned char)((quad[2] << 6) | quad[3]);
                qi = 0;
            }
        }
    }
    if (qi >= 2) {
        out[o++] = (unsigned char)((quad[0] << 2) | (quad[1] >> 4));
        if (qi >= 3) out[o++] = (unsigned char)((quad[1] << 4) | (quad[2] >> 2));
    }
    *outlen = o;
    out[o] = 0;
    return out;
}

/* ------------------------------------------------------------------ */
/* allocation accounting: check BEFORE create, so a rejection is a     */
/* refund rather than a rollback                                       */
/* ------------------------------------------------------------------ */
static int mm_reserve(mm_worker **w_out)
{
    int i;
    mm_mutex_enter(&g_lock);
    if (!g_lim.enabled) { mm_mutex_leave(&g_lock); return -1; }
    if (g_use.threads + 1 > g_lim.max_threads) { mm_violation(1); mm_mutex_leave(&g_lock); return -2; }
    if (g_use.workers + 1 > g_lim.max_workers) { mm_violation(1); mm_mutex_leave(&g_lock); return -3; }
    for (i = 0; i < MM_MAX_WORKERS; i++)
        if (!g_workers[i].used) break;
    if (i >= MM_MAX_WORKERS) { mm_violation(1); mm_mutex_leave(&g_lock); return -3; }
    g_workers[i].used = 1;
    g_workers[i].id = i + 1;
    g_workers[i].dead = 0;
    g_workers[i].revoked = 0;
    g_workers[i].stop = 0;
    g_workers[i].running = 0;
    g_workers[i].inbox_count = 0;
    g_workers[i].msgs_in = g_workers[i].msgs_out = 0;
    g_workers[i].bytes_in = g_workers[i].bytes_out = 0;
    g_workers[i].budget = g_lim.worker_budget_bytes;
    g_workers[i].budget_left = g_lim.worker_budget_bytes;
    g_workers[i].mem_now = g_workers[i].mem_peak = 0;
    g_workers[i].last_alive_ms = mm_now_ms();
    g_workers[i].rt = NULL;
    g_workers[i].ctx = NULL;
    g_workers[i].mod = NULL;
    g_workers[i].dispatch = MBJS_UNDEFINED;
    g_workers[i].path = NULL;
    g_workers[i].reason = 0;
    g_workers[i].why = NULL;
    g_use.workers++;
    g_use.threads++;
    mm_mutex_leave(&g_lock);
    *w_out = &g_workers[i];
    return 0;
}

static int mm_ctx_reserve(void)
{
    int i;
    mm_mutex_enter(&g_lock);
    if (g_use.contexts + 1 > g_lim.max_contexts) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    for (i = 0; i < MM_MAX_CONTEXTS; i++)
        if (!g_ctx[i].used) break;
    if (i >= MM_MAX_CONTEXTS) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    g_ctx[i].used = 1;
    g_ctx[i].kind = 1;
    g_ctx[i].ctx = NULL;
    g_ctx[i].rt = NULL;
    g_ctx[i].worker = 0;
    g_ctx[i].revoked = 0;
    g_use.contexts++;
    mm_mutex_leave(&g_lock);
    return i;
}

static void mm_ctx_release(int slot)
{
    if (slot < 0 || slot >= MM_MAX_CONTEXTS) return;
    mm_mutex_enter(&g_lock);
    if (g_ctx[slot].used) {
        memset(&g_ctx[slot], 0, sizeof(g_ctx[slot]));
        if (g_use.contexts) g_use.contexts--;
    }
    mm_mutex_leave(&g_lock);
}

/* ------------------------------------------------------------------ */
/* worker runtime: a module loader that hands 'mochimulti' to the       */
/* worker's own context and delegates everything else to the host      */
/* ------------------------------------------------------------------ */
typedef struct {
    mm_worker *w;
    void *orig_opaque;
} mm_loader_bridge;

static MBJSModuleDef *mm_worker_loader(MBJSContext *ctx, const char *name,
                                       void *opaque, MBJSValueConst attributes)
{
    MM_T("wloader: '%s'\n", name);
    mm_loader_bridge *b = (mm_loader_bridge *)opaque;
    if (name && b && b->w) {
        char buf[160];
        size_t l;
        const char *n = name;
        if (strncmp(n, "mbjs:", 5) == 0) n += 5;
        l = strlen(n);
        if (l >= sizeof(buf)) l = sizeof(buf) - 1;
        memcpy(buf, n, l);
        buf[l] = '\0';
        l = strlen(buf);
        if (l > 4 && strcmp(buf + l - 4, ".dll") == 0) buf[l - 4] = '\0';
        else if (l > 3 && strcmp(buf + l - 3, ".so") == 0) buf[l - 3] = '\0';
        else if (l > 6 && strcmp(buf + l - 6, ".dylib") == 0) buf[l - 6] = '\0';
        if (strcmp(buf, MM_NAME) == 0) {
            int fail = 0;
            MM_T("wloader: creating cmodule\n");
            if (!b->w->mod) b->w->mod = mm_new_cmodule(ctx, &fail);
            MM_T("wloader: cmodule=%p fail=%d\n", (void *)b->w->mod, fail);
            return b->w->mod;
        }
        if (strcmp(buf, "std") == 0) return api.InitStd(b->w->ctx, "std");
        if (strcmp(buf, "os") == 0) return api.InitOs(b->w->ctx, "os");
    }
    if (api.ModuleLoader && b) return api.ModuleLoader(ctx, name, b->orig_opaque, attributes);
    return NULL;
}

static int mm_eval_module(MBJSContext *ctx, const char *src, size_t len,
                          const char *filename)
{
    MBJSValue val;
    /* Follow mbjs-cli.c:eval_buf() byte for byte:
     *  - COMPILE_ONLY, or EvalFunction() throws "bytecode function expected"
     *  - EvalFunction() TAKES OWNERSHIP of the compiled module: freeing it
     *    again here double-frees the same JSFunction and aborts the runtime
     *    inside free_gc_object() (MBJS_REF_COUNT(p) > 0 assertion).
     *  - the result must be pumped once with mbjs_std_await() so top-level
     *    await resolves before the worker starts its dispatch loop. */
    val = api.Eval(ctx, src, len, filename,
                   MBJS_EVAL_TYPE_MODULE | MBJS_EVAL_FLAG_COMPILE_ONLY);
    if (api.HasException(ctx)) { api.StdDumpError(ctx); return -1; }
    if (api.SetImportMeta) {
        (void)api.SetImportMeta(ctx, val, *filename != '<', true);
        if (api.HasException(ctx)) { api.StdDumpError(ctx); return -1; }
    }
    val = api.EvalFunction(ctx, val);
    if (api.StdAwait) val = api.StdAwait(ctx, val);
    if (api.HasException(ctx)) { api.StdDumpError(ctx); return -1; }
    api.FreeValue(ctx, val);
    return 0;
}

static const char MM_PRELUDE[] =
    "import { reply } from 'mochimulti';\n"
    "globalThis.postMessage = function (v) { reply(JSON.stringify(v)); };\n"
    "globalThis.__mm_handle = function (s) {\n"
    "  try {\n"
    "    var d = JSON.parse(s);\n"
    "    if (typeof globalThis.onmessage === 'function') globalThis.onmessage(d);\n"
    "  } catch (e) {\n"
    "    postMessage({ __mm_error: String(e), __mm_data: s });\n"
    "  }\n"
    "};\n";

/* ------------------------------------------------------------------ */
/* message queues                                                      */
/* ------------------------------------------------------------------ */
/* push into the parent-visible inbox (from a worker, or from the main
 * thread). Returns 0 on success, -1 when MLE/LIMIT fired. */
static int mm_inbox_push(int from, const char *json)
{
    int slot;
    mm_mutex_enter(&g_lock);
    if (g_use.messages >= g_lim.max_messages) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    for (slot = 0; slot < MM_INBOX; slot++) if (!g_inbox[slot].used) break;
    if (slot >= MM_INBOX) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    g_inbox[slot].used = 1;
    g_inbox[slot].from = from;
    g_inbox[slot].json = strdup(json ? json : "null");
    if (!g_inbox[slot].json) {
        g_inbox[slot].used = 0;
        mm_mutex_leave(&g_lock);
        return -1;
    }
    g_inbox_count++;
    g_use.messages++;
    mm_mutex_leave(&g_lock);
    return slot;
}

static int mm_worker_post(mm_worker *w, const char *json)
{
    int slot;
    if (!w || w->dead || w->revoked || w->stop) return -1;
    mm_mutex_enter(&w->lock);
    if (w->inbox_count >= MM_MAILBOX) {
        mm_mutex_leave(&w->lock);
        mm_violation(1);
        return -2;
    }
    for (slot = 0; slot < MM_MAILBOX; slot++) if (!w->inbox[slot].used) break;
    if (slot >= MM_MAILBOX) { mm_mutex_leave(&w->lock); return -2; }
    w->inbox[slot].used = 1;
    w->inbox[slot].from = mm_tls_worker;
    w->inbox[slot].json = strdup(json ? json : "null");
    if (!w->inbox[slot].json) { w->inbox[slot].used = 0; mm_mutex_leave(&w->lock); return -1; }
    w->inbox_count++;
    w->msgs_in++;
    w->bytes_in += strlen(json ? json : "");
    mm_mutex_leave(&w->lock);
    mm_event_set(w->wake);
    return 0;
}

/* ------------------------------------------------------------------ */
/* worker thread body                                                  */
/* ------------------------------------------------------------------ */
#ifdef _WIN32
static unsigned __stdcall mm_worker_main(void *arg)
#else
static void *mm_worker_main(void *arg)
#endif
{
    mm_worker *w = (mm_worker *)arg;
    mm_loader_bridge bridge;
    MM_T("worker %d enter\n", w->id);
    mm_tls_worker = w->id;
    MM_T("worker %d tls-ok\n", w->id);
    bridge.w = w;
    bridge.orig_opaque = NULL;
    char *pathcopy;
    char *src = NULL;
    size_t srclen = 0;
    FILE *f;
    int slot;
    pathcopy = w->path;
    w->path = NULL;
    MM_T("worker %d path=%s\n", w->id, pathcopy ? pathcopy : "(null)");
    if (!pathcopy) { w->stop = 1; goto done; }

    f = fopen(pathcopy, "rb");
    MM_T("worker %d fopen done\n", w->id);
    if (f) {
        if (fseek(f, 0, SEEK_END) == 0) {
            long n = ftell(f);
            if (n > 0) {
                rewind(f);
                src = (char *)malloc((size_t)n + 1);
                if (src) {
                    srclen = fread(src, 1, (size_t)n, f);
                    src[srclen] = '\0';
                }
            }
        }
        fclose(f);
    }
    if (!src) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"worker\":"
            "\"mochimulti\",\"error\":\"script could not be read\"}");
        w->stop = 1;
        goto done;
    }

    /* one runtime per thread: this thread owns every value below */
    MM_T("worker %d new-runtime\n", w->id);
    w->rt = api.NewRuntime();
    MM_T("worker %d rt=%p\n", w->id, (void *)w->rt);
    if (!w->rt) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"error\":"
            "\"runtime could not be created (TLE/CLE)\"}");
        w->stop = 1;
        goto done;
    }
    api.SetMaxStackSize(w->rt, g_lim.worker_stack_bytes);
    api.SetMemoryLimit(w->rt, g_lim.worker_mem_bytes);
    api.StdInitHandlers(w->rt);
    api.SetModuleLoaderFunc2(w->rt, NULL, mm_worker_loader,
                             api.ModuleCheckAttrs, &bridge);
    MM_T("worker %d loader set\n", w->id);
    w->ctx = api.NewContext(w->rt);
    MM_T("worker %d ctx=%p\n", w->id, (void *)w->ctx);
    if (!w->ctx) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"error\":"
            "\"context could not be created\"}");
        w->stop = 1;
        goto done;
    }
    MM_T("worker %d init std/os\n", w->id);
    api.InitStd(w->ctx, "std");
    api.InitOs(w->ctx, "os");
    api.StdAddHelpers(w->ctx, 0, NULL);
    mm_tls_ctx = w->ctx;
    MM_T("worker %d helpers ok\n", w->id);

    /* Register this worker's runtime in the context registry so the governor
     * can see it (CLE accounting) and revoke it. Without this a worker is
     * invisible to contexts() and contextRevoke(), i.e. its access cannot be
     * pulled at all. */
    w->ctxslot = mm_ctx_reserve();
    if (w->ctxslot < 0) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"error\":"
            "\"MM_CLE: Context Limit Exceeded (worker runtime not registered)\"}");
        w->stop = 1;
        goto done;
    }
    {
        int cs = w->ctxslot;
        mm_mutex_enter(&g_lock);
        g_ctx[cs].ctx = w->ctx;
        g_ctx[cs].rt = w->rt;
        g_ctx[cs].worker = w->id;
        mm_mutex_leave(&g_lock);
    }
    MM_T("worker %d context slot %d registered\n", w->id, w->ctxslot);

    MM_T("worker %d eval prelude\n", w->id);
    if (mm_eval_module(w->ctx, MM_PRELUDE, sizeof(MM_PRELUDE) - 1,
                       "mochimulti-prelude.js") != 0) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"error\":"
            "\"prelude failed\"}");
        w->stop = 1;
        goto done;
    }
    if (mm_eval_module(w->ctx, src, srclen, "mochimulti-worker.js") != 0) {
        mm_inbox_push(w->id, "{\"__mm_event\":\"load-error\",\"error\":"
            "\"worker script threw at load time\"}");
        w->stop = 1;
        goto done;
    }
    {
        MBJSValue g = api.GetGlobalObject(w->ctx);
        MBJSValue h = api.GetPropertyStr(w->ctx, g, "__mm_handle");
        api.FreeValue(w->ctx, g);
        if (api.HasException(w->ctx)) { api.FreeValue(w->ctx, h); h = MBJS_UNDEFINED; }
        w->dispatch = h;
    }

    mm_inbox_push(w->id, "{\"__mm_event\":\"online\"}");

    while (!w->stop) {
        w->running = 0;
        w->last_alive_ms = mm_now_ms();
        if (mm_event_wait(w->wake, 16) != 0) {
            /* idle tick: keep timers/promises moving */
            api.StdLoopOnce(w->ctx);
            if (w->revoked) w->stop = 1;
            continue;
        }
        for (;;) {
            char *json = NULL;
            mm_mutex_enter(&w->lock);
            for (slot = 0; slot < MM_MAILBOX; slot++) {
                if (w->inbox[slot].used) {
                    json = w->inbox[slot].json;
                    w->inbox[slot].json = NULL;
                    w->inbox[slot].used = 0;
                    w->inbox_count--;
                    break;
                }
            }
            mm_mutex_leave(&w->lock);
            if (!json) break;

            w->running = 1;
            {
                MBJSValue g = api.GetGlobalObject(w->ctx);
                MBJSValue arg = mm_str(w->ctx, json);
                MBJSValue r;
                free(json);
                r = api.Call(w->ctx, w->dispatch, g, 1, &arg);
                api.FreeValue(w->ctx, arg);
                api.FreeValue(w->ctx, g);
                if (api.HasException(w->ctx)) {
                    api.StdDumpError(w->ctx);
                } else {
                    api.FreeValue(w->ctx, r);
                }
                if (w->budget_left <= w->bytes_out) w->stop = 1;
            }
            w->msgs_out = 0; /* reserved for the reply counter */
            w->running = 0;
            if (w->revoked) { w->stop = 1; break; }
        }
        api.StdLoopOnce(w->ctx);
        if (w->budget && (w->budget_left < w->bytes_out)) {
            w->reason = 2;
            w->stop = 1;
        }
    }

done:
    /* teardown must happen on this thread: only it owns w->rt/w->ctx */
    if (w->ctx) {
        if (!MBJS_IsUndefined(w->dispatch)) { api.FreeValue(w->ctx, w->dispatch); w->dispatch = MBJS_UNDEFINED; }
        api.FreeContext(w->ctx);
        w->ctx = NULL;
    }
    if (w->rt) { api.StdFreeHandlers(w->rt); api.FreeRuntime(w->rt); w->rt = NULL; }
    free(src);
    free(pathcopy);
    mm_tls_ctx = NULL;
    mm_tls_worker = 0;
    /* give the context slot back; the registry carries no live runtime */
    if (w->ctxslot >= 0) { int cs = w->ctxslot; w->ctxslot = -1; mm_ctx_release(cs); }
    w->dead = 1;
#ifdef _WIN32
    return 0;
#else
    return NULL;
#endif
}

/* free a worker slot once its thread has truly finished */
static void mm_worker_reap(mm_worker *w)
{
    int slot, leaked = 0;
    mm_mutex_enter(&g_lock);
    if (g_workers[w - g_workers].used) {
        mm_mutex_leave(&g_lock);
        mm_mutex_enter(&w->lock);
        mm_mutex_leave(&w->lock);
        mm_thread_close(w->thread);
        w->thread = 0;
        mm_event_destroy(w->wake);
        w->wake = NULL;
        mm_mutex_destroy(&w->lock);
        /* drain any leftovers */
        for (slot = 0; slot < MM_MAILBOX; slot++) {
            if (w->inbox[slot].used) { free(w->inbox[slot].json); w->inbox[slot].used = 0; }
        }
        w->inbox_count = 0;
        if (w->rt || w->ctx) leaked = 1;
        mm_mutex_enter(&g_lock);
        memset(&g_workers[w - g_workers], 0, sizeof(mm_worker));
        if (g_use.workers) g_use.workers--;
        if (g_use.threads) g_use.threads--;
        mm_mutex_leave(&g_lock);
        (void)leaked;
    } else {
        mm_mutex_leave(&g_lock);
    }
}

/* kill a worker cooperatively; hard-kill only when asked */
static int mm_worker_kill(int id, const char *code, int force)
{
    mm_worker *w;
    char why[256];
    uint64_t deadline;
    snprintf(why, sizeof(why), "%s", code ? code : "WKE");
    mm_mutex_enter(&g_lock);
    w = mm_worker_by_id(id);
    if (!w) { mm_mutex_leave(&g_lock); return -1; }
    if (w->dead) { mm_mutex_leave(&g_lock); return 0; }
    if (!w->why) w->why = strdup(why);
    w->revoked = 1;
    w->stop = 1;
    w->reason = force ? 9 : 1;
    mm_mutex_leave(&g_lock);
    mm_event_set(w->wake);

    deadline = mm_now_ms() + g_lim.kill_grace_ms;
    while (mm_now_ms() < deadline) {
        if (w->dead) break;
        mm_sleep_ms(1);
    }
    if (!w->dead && force) {
        /* A terminated thread never runs its own teardown, so it can never set
         * w->dead itself. Mark it here: leaving it unmarked keeps the slot (and
         * the worker/thread counters) occupied for the life of the process.
         * The worker's runtime is deliberately NOT freed by us -- releasing a
         * runtime from a thread other than the one terminated mid-use is not
         * safe, so that memory is abandoned and counted as a hard kill. */
        mm_thread_kill_hard(w->thread);
        mm_sleep_ms(20);
        if (!w->dead) {
            mm_mutex_enter(&g_lock);
            w->dead = 1;
            w->reason = 9;
            mm_mutex_leave(&g_lock);
            g_hard_kills++;
            if (w->ctxslot >= 0) { int cs = w->ctxslot; w->ctxslot = -1; mm_ctx_release(cs); }
        }
    }
    if (w->dead) mm_worker_reap(w);
    return w->dead ? 0 : 1;
}

/* ------------------------------------------------------------------ */
/* IO thread                                                           */
/* ------------------------------------------------------------------ */
static int mm_io_alloc(int op, const char *path, const char *data, size_t len,
                        const char **errmsg)
{
    int slot;
    mm_mutex_enter(&g_lock);
    if (g_use.io_jobs + 1 > g_lim.max_io_jobs) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    for (slot = 0; slot < MM_IOQUEUE; slot++) if (!g_io[slot].used) break;
    if (slot >= MM_IOQUEUE) { mm_violation(1); mm_mutex_leave(&g_lock); return -1; }
    g_io[slot].used = 1;
    g_io[slot].done = 0;
    g_io[slot].canceled = 0;
    g_io[slot].claimed = 0;
    g_io[slot].op = op;
    g_io[slot].path = strdup(path);
    g_io[slot].result = -1;
    g_io[slot].err = NULL;
    g_io[slot].len = 0;
    g_io[slot].data = NULL;
    if (!g_io[slot].path) {
        g_io[slot].used = 0;
        mm_mutex_leave(&g_lock);
        return -1;
    }
    if (op == 1) {
        g_io[slot].data = (char *)malloc(len + 1);
        if (!g_io[slot].data) { free(g_io[slot].path); g_io[slot].used = 0; mm_mutex_leave(&g_lock); return -1; }
        memcpy(g_io[slot].data, data, len);
        g_io[slot].data[len] = '\0';
        g_io[slot].len = len;
    }
    g_use.io_jobs++;
    mm_mutex_leave(&g_lock);
    return slot;
}

static void mm_io_free(int slot)
{
    if (slot < 0 || slot >= MM_IOQUEUE) return;
    mm_mutex_enter(&g_lock);
    if (g_io[slot].used) {
        free(g_io[slot].path);
        free(g_io[slot].data);
        free(g_io[slot].err);
        memset(&g_io[slot], 0, sizeof(g_io[slot]));
        if (g_use.io_jobs) g_use.io_jobs--;
    }
    mm_mutex_leave(&g_lock);
}

/* returns 1 when the job finished, 0 when still pending, -1 when canceled */
static int mm_io_state(int slot)
{
    int r;
    if (slot < 0 || slot >= MM_IOQUEUE) return -1;
    mm_mutex_enter(&g_lock);
    if (!g_io[slot].used) r = -1;
    else if (g_io[slot].canceled) r = -1;
    else r = g_io[slot].done ? 1 : 0;
    mm_mutex_leave(&g_lock);
    return r;
}

static void mm_io_run(int slot)
{
    FILE *f;
    if (slot < 0 || slot >= MM_IOQUEUE) return;
    mm_mutex_enter(&g_lock);
    /* `done` is checked as `== 1` and NOT as "non-zero": the claiming thread
     * runs the job while `claimed` is set and `done` is still 0. Only a job
     * that already finished (done == 1) must not be re-run. */
    if (!g_io[slot].used || g_io[slot].canceled || g_io[slot].done == 1) {
        mm_mutex_leave(&g_lock);
        return;
    }
    mm_mutex_leave(&g_lock);

    if (g_io[slot].op == 0) {                    /* read */
        long n = 0;
        char *buf = NULL;
        f = fopen(g_io[slot].path, "rb");
        if (!f) {
            mm_mutex_enter(&g_lock);
            g_io[slot].err = strdup("ENOENT: open failed");
            g_io[slot].done = 1;
            mm_mutex_leave(&g_lock);
            return;
        }
        fseek(f, 0, SEEK_END);
        n = ftell(f);
        rewind(f);
        if (n > 0) {
            buf = (char *)malloc((size_t)n + 1);
            if (buf) {
                size_t got = fread(buf, 1, (size_t)n, f);
                buf[got] = '\0';
                n = (long)got;
            } else n = -1;
        }
        fclose(f);
        mm_mutex_enter(&g_lock);
        if (n < 0) g_io[slot].err = strdup("ENOMEM: allocation failed");
        else { g_io[slot].data = buf; g_io[slot].len = (size_t)n; g_io[slot].result = n; }
        g_io[slot].done = 1;
        mm_mutex_leave(&g_lock);
    } else {                                     /* write */
        size_t wrote = 0;
        f = fopen(g_io[slot].path, "wb");
        if (!f) {
            mm_mutex_enter(&g_lock);
            g_io[slot].err = strdup("ENOENT: open for write failed");
            g_io[slot].done = 1;
            mm_mutex_leave(&g_lock);
            return;
        }
        wrote = fwrite(g_io[slot].data ? g_io[slot].data : "", 1,
                       g_io[slot].len, f);
        if (fclose(f) != 0) {
            mm_mutex_enter(&g_lock);
            g_io[slot].err = strdup("EIO: close failed");
            g_io[slot].done = 1;
            mm_mutex_leave(&g_lock);
            return;
        }
        mm_mutex_enter(&g_lock);
        g_io[slot].result = (long long)wrote;
        g_io[slot].done = 1;
        mm_mutex_leave(&g_lock);
    }
}

#ifdef _WIN32
static unsigned __stdcall mm_io_main(void *arg)
#else
static void *mm_io_main(void *arg)
#endif
{
    (void)arg;
    while (!g_io_stop) {
        int slot;
        if (mm_event_wait(g_io_wake, 50) != 0) continue;
        for (slot = 0; slot < MM_IOQUEUE; slot++) {
            /* claim the job with a dedicated flag. `done` used to double as
             * the claim marker (2), which made every "done != 0" check treat
             * a claimed-but-not-yet-run job as FINISHED: ioAwait returned
             * {ok:true, bytes:-1} with no payload. */
            mm_mutex_enter(&g_lock);
            {
                int go = g_io[slot].used && g_io[slot].done != 1 &&
                         !g_io[slot].canceled && !g_io[slot].claimed;
                if (go) g_io[slot].claimed = 1;
            }
            mm_mutex_leave(&g_lock);
            mm_mutex_enter(&g_lock);
            if (g_io[slot].claimed && g_io[slot].done != 1 && !g_io[slot].canceled) {
                mm_mutex_leave(&g_lock);
                mm_io_run(slot);
            } else {
                mm_mutex_leave(&g_lock);
            }
        }
    }
#ifdef _WIN32
    return 0;
#else
    return NULL;
#endif
}

/* blocking IO performed on the calling thread */
static MBJSValue mm_io_result_json(MBJSContext *ctx, int slot);

static MBJSValue mm_io_blocking(MBJSContext *ctx, int op, const char *path,
                               const char *data, size_t len)
{
    int slot = mm_io_alloc(op, path, data, len, NULL);
    MBJSValue out;
    if (slot < 0) return mm_throw(ctx, "MM_IOLE", "io job limit exceeded");
    mm_io_run(slot);
    out = mm_io_result_json(ctx, slot);
    mm_io_free(slot);
    return out;
}

/* ------------------------------------------------------------------ */
/* module init                                                         */
/* ------------------------------------------------------------------ */
static int mm_mod_init(MBJSContext *ctx, MBJSModuleDef *m)
{
    MM_T("mod_init called (ctx=%p)\n", (void *)ctx);
    return rt.SetModuleExportList(ctx, m, mm_tab, MM_TAB_LEN);
}

/* Resolve host symbols and run the one-time state setup. Called by the
 * standalone module entry below AND, in the merged build, by mochijsnative's
 * own mbjs_init_module so both export tables live in one DLL. */
int mm_setup(void)
{
    const char *missing;
    missing = mbjs_runtime_resolve(&rt);
    if (missing) return -1;
    missing = mm_api_resolve();
    if (missing) return -1;
    if (!g_ready) {
        mm_mutex_init(&g_lock);
        mm_rw_init(&g_gw);
        mm_reg_reset();
        memset(g_workers, 0, sizeof(g_workers));
        memset(g_ctx, 0, sizeof(g_ctx));
        memset(g_locks, 0, sizeof(g_locks));
        memset(g_globals, 0, sizeof(g_globals));
        memset(g_inbox, 0, sizeof(g_inbox));
        memset(g_io, 0, sizeof(g_io));
        g_io_wake = mm_event_new();
        g_io_thread = 0;
        g_io_stop = 0;
        g_io_mode = 0;
        g_glob_version = 0;
        g_inbox_count = 0;
        g_use.threads = g_use.workers = g_use.contexts = 0;
        g_use.mutexes = g_use.messages = g_use.io_jobs = 0;
        g_ready = 1;
    }
    return 0;
}

/* Merge support: hand the whole export table to a host module so the governor
 * surface can be registered inside mochijsnative's DLL. */
const MBJSCFunctionListEntry *mm_export_table(void) { return mm_tab; }
int mm_export_len(void) { return MM_TAB_LEN; }

/* Merge variant for the one name the host module already exports ("version"
 * exists in both tables). AddModuleExportList fails on a duplicate name, so
 * the merged build must not re-declare it -- but instead of DROPPING the
 * governor's own version (which would make it unreachable in the one-DLL
 * build) the merge RENAMES it to "governorVersion", so both versions stay
 * reachable: `version` = host's, `governorVersion()` = governor's. */
const MBJSCFunctionListEntry *mm_export_table_merge(void)
{
    static MBJSCFunctionListEntry buf[MM_TAB_LEN];
    static int built = 0;
    int n = 0, i;
    if (!built) {
        for (i = 0; i < MM_TAB_LEN; i++) {
            buf[n] = mm_tab[i];
            if (!strcmp(mm_tab[i].name, "version"))
                buf[n].name = "governorVersion";
            n++;
        }
        built = 1;
    }
    return buf;
}
int mm_export_len_merge(void) { return MM_TAB_LEN; }

#ifndef MM_MERGE_INTO_MOCHIJSNATIVE
MBJS_MODULE_EXTERN MBJSModuleDef *mbjs_init_module(MBJSContext *ctx,
                                                   const char *name)
{
    MBJSModuleDef *m;
    if (mm_setup() != 0) return NULL;
    mm_tls_ctx = ctx;
    m = rt.NewCModule(ctx, (name && *name) ? name : MM_NAME, mm_mod_init);
    if (!m) return NULL;
    if (rt.AddModuleExportList(ctx, m, mm_tab, MM_TAB_LEN) != 0) return NULL;
    return m;
}
#endif

/* ------------------------------------------------------------------ */
/* IO result -> JS object                                              */
/* ------------------------------------------------------------------ */
static MBJSValue mm_io_result_json(MBJSContext *ctx, int slot)
{
    mm_sb b;
    MBJSValue out;
    int done = 0, canceled = 0, valid = 0;
    long long result = -1;
    char *path = NULL, *err = NULL, *data = NULL;
    size_t len = 0;

    mm_mutex_enter(&g_lock);
    if (slot >= 0 && slot < MM_IOQUEUE && g_io[slot].used) {
        valid = 1;
        done = g_io[slot].done;
        canceled = g_io[slot].canceled;
        result = g_io[slot].result;
        if (g_io[slot].path) path = strdup(g_io[slot].path);
        if (g_io[slot].err) err = strdup(g_io[slot].err);
        if (g_io[slot].data && g_io[slot].len) {
            data = (char *)malloc(g_io[slot].len + 1);
            if (data) { memcpy(data, g_io[slot].data, g_io[slot].len); data[g_io[slot].len] = 0; len = g_io[slot].len; }
        }
    }
    mm_mutex_leave(&g_lock);

    /* FAIL CLOSED. `ok` is true only when the job actually ran to completion
     * with a non-negative byte count and no error. A job that was claimed
     * but never executed, a canceled job, or a bogus handle all report
     * ok:false plus a reason, so a caller can never mistake the initial
     * result value (bytes:-1) for a successful read. */
    if (!valid) err = err ? err : strdup("MM_IOLE: invalid io job handle");
    else if (!err) {
        if (canceled) err = strdup("MM_IOLE: io job was canceled");
        else if (done != 1) err = strdup("MM_IOLE: io job not finished");
        else if (result < 0) err = strdup("MM_IOLE: io operation failed");
    }
    mm_sb_init(&b);
    mm_sb_add(&b, "{\"ok\":");
    mm_sb_add(&b, (valid && done == 1 && !canceled && !err && result >= 0) ? "true" : "false");
    mm_sb_addf(&b, ",\"bytes\":%lld", result);
    if (path) { mm_sb_add(&b, ",\"path\":"); mm_sb_jstr(&b, path); }
    if (err) { mm_sb_add(&b, ",\"error\":"); mm_sb_jstr(&b, err); }
    if (data) {
        char *b64 = mm_b64_encode((const unsigned char *)data, len);
        mm_sb_add(&b, ",\"size\":"); mm_sb_addf(&b, "%zu", len);
        if (b64) { mm_sb_add(&b, ",\"base64\":"); mm_sb_jstr(&b, b64); free(b64); }
    }
    mm_sb_add(&b, "}");
    free(path); free(err); free(data);

    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

/* ------------------------------------------------------------------ */
/* watchdog + JSON dumps                                               */
/* ------------------------------------------------------------------ */
/* Reap every worker slot whose thread has finished. Without this a
 * watchdog-killed worker would keep its slot -- and its worker/thread
 * counter -- for the rest of the process, which is exactly the "numpuk"
 * accumulation the governor exists to prevent. Only the parent thread may do
 * this: the worker thread owns w->rt/w->ctx and frees them itself before it
 * sets w->dead, and CloseHandle() on a still-draining thread is legal. */
static void mm_reap_dead_workers(void)
{
    int i;
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        int reap;
        mm_mutex_enter(&g_lock);
        reap = g_workers[i].used && g_workers[i].dead;
        mm_mutex_leave(&g_lock);
        if (reap) mm_worker_reap(&g_workers[i]);
    }
}

static int mm_watchdog_run(int timeout_ms)
{
    int i, killed = 0;
    size_t t = (timeout_ms > 0) ? (size_t)timeout_ms : g_lim.worker_timeout_ms;
    if (!g_lim.enabled || t == 0) return 0;
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        if (!g_workers[i].used || g_workers[i].dead) continue;
        if (g_workers[i].running && mm_now_ms() - g_workers[i].last_alive_ms > t) {
            if (!g_workers[i].why) g_workers[i].why = strdup("WKE");
            g_workers[i].revoked = 1;
            g_workers[i].stop = 1;
            /* only stamp the grace clock on the FIRST flag. Re-stamping it on
             * every watchdog pass would push the hard-kill deadline forever
             * into the future, so a spinning worker would never be escalated. */
            if (g_workers[i].reason != 3) g_workers[i].marked_ms = mm_now_ms();
            g_workers[i].reason = 3;
            mm_violation(1);
            killed++;
        }
    }
    mm_mutex_leave(&g_lock);
    /* wake the ones we marked */
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        mm_mutex_enter(&g_lock);
        if (g_workers[i].used && g_workers[i].revoked && g_workers[i].reason == 3) {
            mm_event ev = g_workers[i].wake;
            mm_mutex_leave(&g_lock);
            mm_event_set(ev);
        } else mm_mutex_leave(&g_lock);
    }
    /* escalate.
     * A cooperative stop only takes effect between dispatches, and JS is
     * single-threaded: a worker spinning inside one long callback never reaches
     * the dispatch loop, so it would run past its budget forever. After the
     * grace period the parent therefore hard-kills it -- but only after
     * proving the worker does not hold g_lock, because TerminateThread() on a
     * lock holder would deadlock the entire governor. A worker still holding
     * the lock is simply retried on the next watchdog call. */
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        int id = 0;
        mm_mutex_enter(&g_lock);
        if (g_workers[i].used && !g_workers[i].dead && g_workers[i].reason == 3 &&
            mm_now_ms() - g_workers[i].marked_ms > g_lim.kill_grace_ms)
            id = g_workers[i].id;
        mm_mutex_leave(&g_lock);
        if (id && mm_mutex_try(&g_lock)) {
            mm_mutex_leave(&g_lock);
            mm_worker_kill(id, "WKE", 1);
            killed++;
        }
    }
    /* a watchdog kill is only a mark: the slot must actually be reaped or the
     * counters never fall back down */
    mm_reap_dead_workers();
    return killed;
}

static void mm_limits_json(mm_sb *b)
{
    mm_sb_add(b, "{\"enabled\":");
    mm_sb_add(b, g_lim.enabled ? "true" : "false");
    mm_sb_addf(b, ",\"max_threads\":%zu", g_lim.max_threads);
    mm_sb_addf(b, ",\"max_workers\":%zu", g_lim.max_workers);
    mm_sb_addf(b, ",\"max_contexts\":%zu", g_lim.max_contexts);
    mm_sb_addf(b, ",\"max_mutexes\":%zu", g_lim.max_mutexes);
    mm_sb_addf(b, ",\"max_messages\":%zu", g_lim.max_messages);
    mm_sb_addf(b, ",\"max_io_jobs\":%zu", g_lim.max_io_jobs);
    mm_sb_addf(b, ",\"worker_mem_bytes\":%zu", g_lim.worker_mem_bytes);
    mm_sb_addf(b, ",\"worker_stack_bytes\":%zu", g_lim.worker_stack_bytes);
    mm_sb_addf(b, ",\"worker_timeout_ms\":%zu", g_lim.worker_timeout_ms);
    mm_sb_addf(b, ",\"worker_budget_bytes\":%zu", g_lim.worker_budget_bytes);
    mm_sb_addf(b, ",\"lock_time_limit_us\":%zu", g_lim.lock_time_limit_us);
    mm_sb_addf(b, ",\"kill_grace_ms\":%zu", g_lim.kill_grace_ms);
    mm_sb_add(b, "}");
}

static MBJSValue mm_dump(MBJSContext *ctx, const char *json)
{
    if (!json) return MBJS_EXCEPTION;
    return api.ParseJSON(ctx, json, strlen(json), "mochimulti");
}

/* ------------------------------------------------------------------ */
/* exports: engine / host information                                  */
/* ------------------------------------------------------------------ */
static MBJSValue mm_version(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    (void)this_val; (void)argc; (void)argv;
    return mm_str(ctx, MM_NAME " " MM_VERSION);
}

static MBJSValue mm_host_info(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_sb_add(&b, "{\"module\":\"" MM_NAME "\",\"version\":\"" MM_VERSION "\"");
    mm_sb_addf(&b, ",\"cores\":%d", mm_cpu_count());
    mm_sb_addf(&b, ",\"physMemBytes\":%llu", (unsigned long long)mm_phys_mem());
    mm_sb_addf(&b, ",\"availMemBytes\":%llu", (unsigned long long)mm_avail_mem());
    mm_sb_add(&b, ",\"hostMem\":true");
    mm_sb_addf(&b, ",\"threads\":%zu", g_use.threads);
    mm_sb_addf(&b, ",\"workers\":%zu", g_use.workers);
    mm_sb_addf(&b, ",\"contexts\":%zu", g_use.contexts);
    mm_sb_addf(&b, ",\"ioMode\":%d", g_io_mode);
    mm_sb_addf(&b, ",\"globals\":%d", (int)(g_glob_version ? 1 : 0));
    mm_sb_add(&b, ",\"limits\":");
    { mm_sb l; mm_sb_init(&l); mm_limits_json(&l); mm_sb_add(&b, l.p ? l.p : "{}"); mm_sb_free(&l); }
    mm_sb_add(&b, "}");
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_cores(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    (void)this_val; (void)argc; (void)argv;
    return mm_i(ctx, mm_cpu_count());
}

/* ------------------------------------------------------------------ */
/* exports: worker pool                                                */
/* ------------------------------------------------------------------ */
static int mm_wait_ready(int worker_id, int timeout_ms)
{
    uint64_t deadline = mm_now_ms() + (uint64_t)(timeout_ms > 0 ? timeout_ms : 0);
    for (;;) {
        int i, found = 0, dead = 0;
        mm_worker *w;
        mm_mutex_enter(&g_lock);
        for (i = 0; i < MM_INBOX; i++)
            if (g_inbox[i].used && g_inbox[i].from == worker_id) { found = 1; break; }
        w = mm_worker_by_id(worker_id);
        if (w && w->dead) dead = 1;
        mm_mutex_leave(&g_lock);
        if (found) return 0;
        if (dead) return -1;
        if (mm_now_ms() > deadline) return -1;
        mm_sleep_ms(2);
    }
}

static MBJSValue mm_pool_new(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, count, i, base = -1;
    size_t plen = 0;
    const char *path;
    int created[MM_MAX_WORKERS];
    int ncreated = 0;
    char *init_json = NULL;
    (void)this_val;

    if (argc < 2) return mm_throw(ctx, "MM_ARGS", "poolNew(count, workerPath, initJson?)");
    count = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok || count < 1) return mm_throw(ctx, "MM_ARGS", "count must be a positive integer");
    path = mm_cstr(ctx, argv[1], &plen);
    if (!path) return mm_throw(ctx, "MM_ARGS", "workerPath must be a string");
    if (count > MM_MAX_WORKERS) { mm_freestr(ctx, path); return mm_throw(ctx, "MM_WLE", "worker registry capacity exceeded"); }
    if (g_use.workers + (size_t)count > g_lim.max_workers) {
        mm_freestr(ctx, path);
        return mm_throw(ctx, "MM_WLE", "Worker Limit Exceeded");
    }
    if (g_use.threads + (size_t)count > g_lim.max_threads) {
        mm_freestr(ctx, path);
        return mm_throw(ctx, "MM_TLE", "Thread Limit Exceeded");
    }
    /* every worker registers its own runtime in the context registry, so the
     * pool can be refused before a single thread exists */
    if (g_use.contexts + (size_t)count > g_lim.max_contexts) {
        mm_freestr(ctx, path);
        return mm_throw(ctx, "MM_CLE", "Context Limit Exceeded");
    }
    if (argc >= 3 && MBJS_IsString(argv[2])) {
        size_t n = 0;
        const char *s = mm_cstr(ctx, argv[2], &n);
        if (s) { init_json = strdup(s); mm_freestr(ctx, s); }
    }

    for (i = 0; i < count; i++) {
        mm_worker *w;
        if (mm_reserve(&w) != 0) {
            int j;
            for (j = 0; j < ncreated; j++) mm_worker_kill(created[j], "MM_CLE", 1);
            free(init_json);
            mm_freestr(ctx, path);
            return mm_throw(ctx, "MM_WLE", "Worker Limit Exceeded while creating the pool");
        }
        mm_mutex_init(&w->lock);
        w->wake = mm_event_new();
        w->path = strdup(path);
        w->thread = mm_thread_start(mm_worker_main, w);
        if (!mm_thread_alive(w->thread)) {
            mm_worker_reap(w);
            continue;
        }
        created[ncreated++] = w->id;
    }
    mm_freestr(ctx, path);
    if (ncreated == 0) { free(init_json); return mm_throw(ctx, "MM_TLE", "no worker thread could be started"); }
    base = created[0];

    for (i = 0; i < ncreated; i++) {
        if (mm_wait_ready(created[i], 5000) != 0) {
            int j;
            char msg[160];
            snprintf(msg, sizeof(msg), "worker %d never came online (TLE/CLE?)", created[i]);
            for (j = 0; j < ncreated; j++) mm_worker_kill(created[j], "MM_TLE", 1);
            free(init_json);
            return mm_throw(ctx, "MM_TLE", msg);
        }
    }
    if (init_json) {
        for (i = 0; i < ncreated; i++) {
            mm_worker *w = mm_worker_by_id(created[i]);
            if (w) mm_worker_post(w, init_json);
        }
        free(init_json);
    }
    return mm_i(ctx, base);
}

static MBJSValue mm_pool_post(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, pool, index;
    size_t n = 0;
    const char *json;
    mm_worker *w;
    (void)this_val;
    if (argc < 3) return mm_throw(ctx, "MM_ARGS", "poolPost(poolId, workerIndex, json)");
    pool = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "poolId must be a number");
    index = mm_arg_size(ctx, argv[1], 0, &ok);
    if (!ok || index < 0) return mm_throw(ctx, "MM_ARGS", "workerIndex must be >= 0");
    json = mm_cstr(ctx, argv[2], &n);
    if (!json) return mm_throw(ctx, "MM_ARGS", "json must be a string");
    w = mm_worker_by_id(pool + index);
    if (!w) { mm_freestr(ctx, json); return mm_throw(ctx, "MM_REV", "worker does not exist (killed or out of range)"); }
    /* check the worker's own state BEFORE handing it to mm_worker_post. Inside
     * the kill grace window the slot still exists but the worker is already
     * revoked/stopping, and mm_worker_post() used to report that as a bare -1
     * which this function turned into a silent 0 -- the message was dropped and
     * nobody could tell. */
    mm_mutex_enter(&g_lock);
    {
        int stopped = w->dead || w->revoked || w->stop;
        mm_mutex_leave(&g_lock);
        if (stopped) { mm_freestr(ctx, json); return mm_throw(ctx, "MM_REV", "worker is revoked or stopping"); }
    }
    {
        int r = mm_worker_post(w, json);
        mm_freestr(ctx, json);
        if (r == -2) return mm_throw(ctx, "MM_MLE", "worker mailbox full (Message Limit Exceeded)");
        if (r == -1) return mm_throw(ctx, "MM_REV", "worker refused the message");
        return mm_i(ctx, r == 0 ? 1 : 0);
    }
}

static MBJSValue mm_pool_broadcast(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, pool, sent = 0, i;
    size_t n = 0;
    const char *json;
    (void)this_val;
    if (argc < 2) return mm_throw(ctx, "MM_ARGS", "broadcast(poolId, json)");
    pool = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "poolId must be a number");
    json = mm_cstr(ctx, argv[1], &n);
    if (!json) return mm_throw(ctx, "MM_ARGS", "json must be a string");
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        if (g_workers[i].used && !g_workers[i].dead &&
            g_workers[i].id >= pool && g_workers[i].id < pool + MM_MAX_WORKERS) {
            int r = mm_worker_post(&g_workers[i], json);
            if (r == 0) sent++;
        }
    }
    mm_mutex_leave(&g_lock);
    mm_freestr(ctx, json);
    return mm_i(ctx, sent);
}

static MBJSValue mm_pool_size(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, pool, i, n = 0;
    (void)this_val;
    if (argc < 1) return mm_i(ctx, (int)g_use.workers);
    pool = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "poolId must be a number");
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++)
        if (g_workers[i].used && !g_workers[i].dead && g_workers[i].id >= pool)
            n++;
    mm_mutex_leave(&g_lock);
    return mm_i(ctx, n);
}

static MBJSValue mm_poll(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, maxms = 0;
    int i;
    uint64_t deadline;
    MBJSValue out;
    (void)this_val;
    if (argc >= 1) { maxms = mm_arg_size(ctx, argv[0], 0, &ok); if (!ok) maxms = 0; }
    if (maxms < 0) maxms = 0;
    mm_watchdog_run(-1);
    deadline = mm_now_ms() + (uint64_t)maxms;
    for (;;) {
        mm_sb b;
        int first = 1;
        mm_sb_init(&b);
        mm_sb_add(&b, "[");
        mm_mutex_enter(&g_lock);
        for (i = 0; i < MM_INBOX; i++) {
            if (!g_inbox[i].used) continue;
            if (!first) mm_sb_add(&b, ",");
            first = 0;
            mm_sb_addf(&b, "{\"from\":%d,\"data\":", g_inbox[i].from);
            if (g_inbox[i].json) mm_sb_add(&b, g_inbox[i].json);
            else mm_sb_add(&b, "null");
            mm_sb_add(&b, "}");
            free(g_inbox[i].json);
            g_inbox[i].json = NULL;
            g_inbox[i].used = 0;
            if (g_inbox_count > 0) g_inbox_count--;
            if (g_use.messages) g_use.messages--;
        }
        mm_mutex_leave(&g_lock);
        mm_sb_add(&b, "]");
        if (!first) {
            out = mm_dump(ctx, b.p);
            mm_sb_free(&b);
            return out;
        }
        mm_sb_free(&b);
        if (maxms == 0) {
            out = api.ParseJSON(ctx, "[]", 2, "mochimulti");
            return out;
        }
        if (mm_now_ms() > deadline) return api.ParseJSON(ctx, "[]", 2, "mochimulti");
        api.StdLoopOnce(ctx);
        mm_sleep_ms(2);
    }
}

static MBJSValue mm_pool_terminate(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, pool, i, n = 0;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "poolTerminate(poolId)");
    pool = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "poolId must be a number");
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        if (g_workers[i].used && g_workers[i].id >= pool) {
            int id = g_workers[i].id;
            mm_mutex_leave(&g_lock);
            mm_worker_kill(id, "TERM", 1);
            mm_mutex_enter(&g_lock);
            n++;
        }
    }
    mm_mutex_leave(&g_lock);
    /* workers that were already dead (watchdog kill) are not touched by the
     * loop above -- reap them so the slot and the counters are released */
    mm_reap_dead_workers();
    (void)ctx;
    return mm_i(ctx, n);
}

static MBJSValue mm_worker_kill_fn(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, id, force = 0, r;
    size_t n = 0;
    const char *code = NULL;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "workerKill(workerId, code?, force?)");
    id = mm_arg_size(ctx, argv[0], 0, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "workerId must be a number");
    if (argc >= 2 && MBJS_IsString(argv[2 - 1])) code = mm_cstr(ctx, argv[1], &n);
    if (argc >= 3 && MBJS_IsNumber(argv[2])) { int f = (int)mm_to_num(argv[2]); force = f ? 1 : 0; }
    r = mm_worker_kill(id, code ? code : "WKE", force);
    if (code) mm_freestr(ctx, code);
    if (r < 0) return mm_throw(ctx, "MM_REV", "worker does not exist");
    return mm_i(ctx, r == 0 ? 1 : 0);
}

static MBJSValue mm_workers_list(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first = 1;
    (void)this_val; (void)argc; (void)argv;
    mm_watchdog_run(-1);
    mm_sb_init(&b);
    mm_sb_add(&b, "[");
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        if (!g_workers[i].used) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_addf(&b, "{\"id\":%d,\"slot\":%d,\"dead\":%s,\"revoked\":%s,\"running\":%s,\"stop\":%s",
                   g_workers[i].id, i,
                   g_workers[i].dead ? "true" : "false",
                   g_workers[i].revoked ? "true" : "false",
                   g_workers[i].running ? "true" : "false",
                   g_workers[i].stop ? "true" : "false");
        mm_sb_addf(&b, ",\"reason\":%d", g_workers[i].reason);
        mm_sb_addf(&b, ",\"queued\":%d", g_workers[i].inbox_count);
        mm_sb_addf(&b, ",\"msgsIn\":%llu", (unsigned long long)g_workers[i].msgs_in);
        mm_sb_addf(&b, ",\"bytesIn\":%llu", (unsigned long long)g_workers[i].bytes_in);
        mm_sb_addf(&b, ",\"ageMs\":%llu", (unsigned long long)(mm_now_ms() - g_workers[i].last_alive_ms));
        if (g_workers[i].why) { mm_sb_add(&b, ",\"why\":"); mm_sb_jstr(&b, g_workers[i].why); }
        mm_sb_add(&b, "}");
    }
    mm_mutex_leave(&g_lock);
    /* reap finished ones so slots are recycled */
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_WORKERS; i++)
        if (g_workers[i].used && g_workers[i].dead) {
            mm_mutex_leave(&g_lock);
            mm_worker_reap(&g_workers[i]);
            mm_mutex_enter(&g_lock);
        }
    mm_mutex_leave(&g_lock);
    mm_sb_add(&b, "]");
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_reply(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *json;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "reply(json) is meant to be called inside a worker");
    json = mm_cstr(ctx, argv[0], &n);
    if (!json) return mm_throw(ctx, "MM_ARGS", "reply(json) needs a string");
    if (mm_tls_worker == 0) {
        mm_freestr(ctx, json);
        return mm_throw(ctx, "MM_REV", "reply() is only valid inside a worker thread");
    }
    {
        int r = mm_inbox_push(mm_tls_worker, json);
        mm_freestr(ctx, json);
        if (r < 0) return mm_throw(ctx, "MM_MLE", "parent inbox full (Message Limit Exceeded)");
        return mm_i(ctx, r);
    }
}

/* ------------------------------------------------------------------ */
/* exports: contexts                                                   */
/* ------------------------------------------------------------------ */
static MBJSValue mm_contexts(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first = 1;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_sb_add(&b, "[{\"id\":0,\"kind\":\"parent\",\"revoked\":false,\"active\":true}");
    first = 0;   /* the parent entry above is already the first element */
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_CONTEXTS; i++) {
        if (!g_ctx[i].used) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_addf(&b, "{\"id\":%d,\"slot\":%d,\"kind\":\"%s\",\"revoked\":%s,\"active\":true,\"worker\":%d}",
                   i + 1, i, g_ctx[i].kind == 1 ? "worker" : "parent",
                   g_ctx[i].revoked ? "true" : "false", g_ctx[i].worker);
    }
    mm_mutex_leave(&g_lock);
    mm_sb_add(&b, "]");
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_context_revoke(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, slot;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "contextRevoke(slot, code?)");
    slot = mm_arg_size(ctx, argv[0], 0, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "slot must be a number");
    if (slot == 0) return mm_throw(ctx, "MM_REV", "the parent context cannot be revoked from itself");
    slot -= 1;
    if (slot < 0 || slot >= MM_MAX_CONTEXTS) return mm_throw(ctx, "MM_REV", "no such context");
    mm_mutex_enter(&g_lock);
    if (!g_ctx[slot].used) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_REV", "no such context"); }
    g_ctx[slot].revoked = 1;
    {
        int w = g_ctx[slot].worker;
        mm_mutex_leave(&g_lock);
        if (w) mm_worker_kill(w, "CLE", 0);
    }
    return mm_i(ctx, 1);
}

/* ------------------------------------------------------------------ */
/* exports: mutex arbiter (never auto-acquires)                        */
/* ------------------------------------------------------------------ */
static MBJSValue mm_mutex_new(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int i, limit;
    size_t n = 0;
    const char *name = NULL;
    (void)this_val;
    if (argc >= 1 && MBJS_IsString(argv[0])) name = mm_cstr(ctx, argv[0], &n);
    limit = (argc >= 2 && MBJS_IsNumber(argv[1])) ? (int)mm_to_num(argv[1]) : -1;

    mm_mutex_enter(&g_lock);
    if (g_use.mutexes + 1 > g_lim.max_mutexes) {
        mm_mutex_leave(&g_lock);
        if (name) mm_freestr(ctx, name);
        mm_violation(1);
        return mm_throw(ctx, "MM_MxLE", "Mutex Limit Exceeded");
    }
    for (i = 0; i < MM_MAX_LOCKS; i++) if (!g_locks[i].used) break;
    if (i >= MM_MAX_LOCKS) {
        mm_mutex_leave(&g_lock);
        if (name) mm_freestr(ctx, name);
        return mm_throw(ctx, "MM_MxLE", "mutex registry full");
    }
    g_locks[i].used = 1;
    g_locks[i].id = i + 1;
    g_locks[i].name = name ? strdup(name) : strdup("anonymous");
    g_locks[i].time_limit_us = (limit > 0) ? (uint64_t)limit : g_lim.lock_time_limit_us;
    g_locks[i].held = 0;
    g_locks[i].revoked = 0;
    g_locks[i].owner = 0;
    g_locks[i].waiters = g_locks[i].acquisitions = g_locks[i].strikes = 0;
    g_use.mutexes++;
    mm_mutex_leave(&g_lock);
    if (name) mm_freestr(ctx, name);
    return mm_i(ctx, i + 1);
}

static MBJSValue mm_mutex_delete(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, id, i;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "mutexDelete(id)");
    id = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "id must be a number");
    if (id < 1 || id > MM_MAX_LOCKS) return mm_throw(ctx, "MM_MxLE", "no such mutex");
    mm_mutex_enter(&g_lock);
    if (!g_locks[id - 1].used) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_MxLE", "no such mutex"); }
    if (g_locks[id - 1].held && g_locks[id - 1].owner != mm_tls_worker) {
        g_locks[id - 1].strikes++;
        mm_mutex_leave(&g_lock);
        return mm_throw(ctx, "MM_MxLE", "mutex is held by another owner");
    }
    free(g_locks[id - 1].name);
    memset(&g_locks[id - 1], 0, sizeof(g_locks[id - 1]));
    if (g_use.mutexes) g_use.mutexes--;
    (void)i;
    mm_mutex_leave(&g_lock);
    return mm_i(ctx, 1);
}

static MBJSValue mm_mutex_acquire(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, id, i;
    uint64_t limit;
    int req = -1;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "mutexAcquire(id, timeoutUs?)");
    id = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "id must be a number");
    if (id < 1 || id > MM_MAX_LOCKS) return mm_throw(ctx, "MM_MxLE", "no such mutex");
    if (argc >= 2 && MBJS_IsNumber(argv[1])) { int t = (int)mm_to_num(argv[1]); req = t; }

    mm_mutex_enter(&g_lock);
    if (!g_locks[id - 1].used) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_MxLE", "no such mutex"); }
    if (g_locks[id - 1].revoked) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_REV", "mutex revoked"); }
    limit = (req >= 0) ? (uint64_t)req : g_locks[id - 1].time_limit_us;
    g_locks[id - 1].waiters++;
    mm_mutex_leave(&g_lock);

    {
        /* limit is ALREADY microseconds (time_limit_us / the timeoutUs arg)
         * and mm_now_us() is microseconds. The old code multiplied by 1000
         * here, which made every mutex time limit 1000x too lax: a lock with
         * lock_time_limit_us = 250000 (0.25s) actually blocked a caller for
         * 250 seconds before failing. Never rescale a value that is already
         * in the target unit. */
        uint64_t deadline = mm_now_us() + (limit ? (uint64_t)limit : 1ULL);
        while (g_locks[id - 1].held) {
            if (mm_now_us() > deadline) {
                mm_mutex_enter(&g_lock);
                g_locks[id - 1].waiters--;   /* the wait is over on every exit path */
                g_locks[id - 1].strikes++;
                mm_mutex_leave(&g_lock);
                mm_violation(1);
                return mm_throw(ctx, "MM_MxLE", "mutex could not be acquired within the time limit");
            }
            mm_sleep_ms(1);
        }
        mm_mutex_enter(&g_lock);
        g_locks[id - 1].waiters--;   /* no longer waiting: either holding it or refused */
        if (g_locks[id - 1].held || g_locks[id - 1].revoked) {
            g_locks[id - 1].strikes++;
            mm_mutex_leave(&g_lock);
            return mm_throw(ctx, "MM_MxLE", "mutex acquisition raced and was refused");
        }
        g_locks[id - 1].held = 1;
        g_locks[id - 1].owner = mm_tls_worker;
        g_locks[id - 1].acquisitions++;
        (void)i;
        mm_mutex_leave(&g_lock);
    }
    return mm_i(ctx, 1);
}

static MBJSValue mm_mutex_release(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, id;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "mutexRelease(id)");
    id = mm_arg_size(ctx, argv[0], 1, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "id must be a number");
    if (id < 1 || id > MM_MAX_LOCKS) return mm_throw(ctx, "MM_MxLE", "no such mutex");
    mm_mutex_enter(&g_lock);
    if (!g_locks[id - 1].used) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_MxLE", "no such mutex"); }
    if (!g_locks[id - 1].held) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_MxLE", "mutex is not held"); }
    if (g_locks[id - 1].owner != mm_tls_worker) {
        g_locks[id - 1].strikes++;
        mm_mutex_leave(&g_lock);
        return mm_throw(ctx, "MM_MxLE", "mutex is owned by another thread");
    }
    g_locks[id - 1].held = 0;
    g_locks[id - 1].owner = 0;
    mm_mutex_leave(&g_lock);
    return mm_i(ctx, 1);
}

static MBJSValue mm_mutexes_list(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first = 1;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_sb_add(&b, "[");
    mm_mutex_enter(&g_lock);
    for (i = 0; i < MM_MAX_LOCKS; i++) {
        if (!g_locks[i].used) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_addf(&b, "{\"id\":%d", g_locks[i].id);
        mm_sb_add(&b, ",\"name\":"); mm_sb_jstr(&b, g_locks[i].name);
        mm_sb_addf(&b, ",\"held\":%s", g_locks[i].held ? "true" : "false");
        mm_sb_addf(&b, ",\"owner\":%d", g_locks[i].owner);
        mm_sb_addf(&b, ",\"revoked\":%s", g_locks[i].revoked ? "true" : "false");
        mm_sb_addf(&b, ",\"timeLimitUs\":%llu", (unsigned long long)g_locks[i].time_limit_us);
        mm_sb_addf(&b, ",\"waiters\":%llu", (unsigned long long)g_locks[i].waiters);
        mm_sb_addf(&b, ",\"acquisitions\":%llu", (unsigned long long)g_locks[i].acquisitions);
        mm_sb_addf(&b, ",\"strikes\":%llu", (unsigned long long)g_locks[i].strikes);
        mm_sb_add(&b, "}");
    }
    mm_mutex_leave(&g_lock);
    mm_sb_add(&b, "]");
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

/* ------------------------------------------------------------------ */
/* exports: blocking / non-blocking IO                                 */
/* ------------------------------------------------------------------ */
static void mm_io_thread_start(void)
{
    if (mm_thread_alive(g_io_thread)) return;
    if (!g_io_wake) g_io_wake = mm_event_new();
    g_io_thread = mm_thread_start(mm_io_main, NULL);
}

static MBJSValue mm_io_mode_fn(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    (void)this_val; (void)argc; (void)argv;
    return mm_i(ctx, g_io_mode);
}

static MBJSValue mm_io_set_mode(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, m;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "ioSetMode(0|1) - 0 blocking, 1 non-blocking");
    m = mm_arg_size(ctx, argv[0], 0, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "mode must be 0 or 1");
    g_io_mode = m ? 1 : 0;
    if (g_io_mode) mm_io_thread_start();
    return mm_i(ctx, g_io_mode);
}

/* performs an IO op now (blocking) or queues it on the io thread */
static MBJSValue mm_io_common(MBJSContext *ctx, int op, const char *path,
                              const char *data, size_t len)
{
    if (g_io_mode == 0) return mm_io_blocking(ctx, op, path, data, len);
    {
        int slot = mm_io_alloc(op, path, data, len, NULL);
        if (slot < 0) return mm_throw(ctx, "MM_IOLE", "IO Job Limit Exceeded");
        mm_io_thread_start();
        mm_event_set(g_io_wake);
        return mm_i(ctx, slot);
    }
}

static MBJSValue mm_io_read(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *path;
    MBJSValue out;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "ioRead(path)");
    path = mm_cstr(ctx, argv[0], &n);
    if (!path) return mm_throw(ctx, "MM_ARGS", "path must be a string");
    out = mm_io_common(ctx, 0, path, NULL, 0);
    mm_freestr(ctx, path);
    return out;
}

static MBJSValue mm_io_write(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t pn = 0, dn = 0;
    const char *path, *data;
    MBJSValue out;
    (void)this_val;
    if (argc < 2) return mm_throw(ctx, "MM_ARGS", "ioWrite(path, data)");
    path = mm_cstr(ctx, argv[0], &pn);
    if (!path) return mm_throw(ctx, "MM_ARGS", "path must be a string");
    data = mm_cstr(ctx, argv[1], &dn);
    if (!data) { mm_freestr(ctx, path); return mm_throw(ctx, "MM_ARGS", "data must be a string"); }
    out = mm_io_common(ctx, 1, path, data, dn);
    mm_freestr(ctx, path);
    mm_freestr(ctx, data);
    return out;
}

static MBJSValue mm_io_await(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, handle, maxms, waited = 0;
    uint64_t deadline;
    MBJSValue out;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "ioAwait(handle, timeoutMs)");
    handle = mm_arg_size(ctx, argv[0], 0, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "handle must be a number");
    maxms = 0;
    if (argc >= 2) { int t = mm_arg_size(ctx, argv[1], 0, &ok); if (ok && t > 0) maxms = t; }
    deadline = mm_now_ms() + (uint64_t)(maxms ? maxms : 30000);
    for (;;) {
        int st = mm_io_state(handle);
        if (st == 1) { out = mm_io_result_json(ctx, handle); mm_io_free(handle); return out; }
        if (st == -1) { mm_io_free(handle); return mm_throw(ctx, "MM_IOLE", "io job was canceled or does not exist"); }
        if (mm_now_ms() > deadline) return mm_throw(ctx, "MM_TLE", "ioAwait timed out waiting for the io thread");
        if (mm_tls_ctx) api.StdLoopOnce(mm_tls_ctx);
        (void)waited;
        mm_sleep_ms(1);
    }
}

static MBJSValue mm_io_cancel(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, handle;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "ioCancel(handle)");
    handle = mm_arg_size(ctx, argv[0], 0, &ok);
    if (!ok) return mm_throw(ctx, "MM_ARGS", "handle must be a number");
    if (handle < 0 || handle >= MM_IOQUEUE) return mm_throw(ctx, "MM_IOLE", "no such io job");
    mm_mutex_enter(&g_lock);
    if (!g_io[handle].used) { mm_mutex_leave(&g_lock); return mm_i(ctx, 0); }
    g_io[handle].canceled = 1;
    g_io[handle].done = 1;
    mm_mutex_leave(&g_lock);
    mm_io_free(handle);
    return mm_i(ctx, 1);
}

static MBJSValue mm_io_stat(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *path;
    FILE *f;
    long long size = -1;
    int exists;
    MBJSValue out;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "ioStat(path)");
    path = mm_cstr(ctx, argv[0], &n);
    if (!path) return mm_throw(ctx, "MM_ARGS", "path must be a string");
    exists = 0;
    f = fopen(path, "rb");
    if (f) {
        exists = 1;
        if (fseek(f, 0, SEEK_END) == 0) { long t = ftell(f); if (t >= 0) size = t; }
        fclose(f);
    }
    {
        mm_sb b;
        mm_sb_init(&b);
        mm_sb_addf(&b, "{\"exists\":%s,\"size\":%lld", exists ? "true" : "false", size);
        mm_sb_add(&b, ",\"path\":"); mm_sb_jstr(&b, path);
        mm_sb_add(&b, "}");
        out = mm_dump(ctx, b.p);
        mm_sb_free(&b);
    }
    mm_freestr(ctx, path);
    return out;
}

/* ------------------------------------------------------------------ */
/* exports: process-global context registry                            */
/* ------------------------------------------------------------------ */
static MBJSValue mm_global_set(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *key, *json = NULL;
    int r;
    MBJSValue out;
    (void)this_val;
    if (argc < 2) return mm_throw(ctx, "MM_ARGS", "globalSet(key, value)");
    key = mm_cstr(ctx, argv[0], &n);
    if (!key) return mm_throw(ctx, "MM_ARGS", "key must be a string");
    if (MBJS_IsString(argv[1])) {
        /* store the string AS a JSON string literal (quoted + escaped), so
         * globalGet's ParseJSON round-trips it back to the same JS string.
         * Storing the raw text made globalGet throw a SyntaxError on every
         * non-numeric string value. */
        MBJSValue qs = api.JSONStringify(ctx, argv[1], MBJS_UNDEFINED, MBJS_UNDEFINED);
        if (!api.HasException(ctx)) {
            size_t ln = 0;
            json = mm_cstr(ctx, qs, &ln);
            api.FreeValue(ctx, qs);
        } else {
            api.FreeValue(ctx, qs);
        }
    } else if (!MBJS_IsUndefined(argv[1]) && !MBJS_IsNull(argv[1])) {
        MBJSValue s = api.JSONStringify(ctx, argv[1], MBJS_UNDEFINED, MBJS_UNDEFINED);
        if (!api.HasException(ctx)) {
            size_t ln = 0;
            json = mm_cstr(ctx, s, &ln);
            api.FreeValue(ctx, s);
        } else {
            api.FreeValue(ctx, s);
        }
    }
    if (!json) { mm_freestr(ctx, key); return mm_throw(ctx, "MM_ARGS", "value must be JSON-stringifiable"); }
    /* optional third arg: ttlMs (milliseconds). 0/absent = no expiry.
     * This used to be passed by the JS wrapper and then silently dropped,
     * because the export only declared arity 2. */
    {
        unsigned long long ttl_us = 0;
        if (argc >= 3 && MBJS_IsNumber(argv[2])) {
            double ms = mm_to_num(argv[2]);
            if (ms > 0) ttl_us = (unsigned long long)(ms * 1000.0);
        }
        r = mm_glob_set(key, json, ttl_us);
    }
    mm_freestr(ctx, key);
    mm_freestr(ctx, json);
    if (r != 0) return mm_throw(ctx, "MM_MLE", "global registry full (or key too long)");
    return api.ParseJSON(ctx, "true", 4, "mochimulti");
}

static MBJSValue mm_global_get(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *key;
    char *json;
    MBJSValue out;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "globalGet(key)");
    key = mm_cstr(ctx, argv[0], &n);
    if (!key) return mm_throw(ctx, "MM_ARGS", "key must be a string");
    json = mm_glob_get(key);
    mm_freestr(ctx, key);
    if (!json) return api.ParseJSON(ctx, "null", 4, "mochimulti");
    out = mm_dump(ctx, json);
    free(json);
    return out;
}

static MBJSValue mm_global_version(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *key;
    unsigned long long v;
    (void)this_val;
    if (argc < 1) return mm_d(ctx, (double)g_glob_version);
    key = mm_cstr(ctx, argv[0], &n);
    if (!key) return mm_throw(ctx, "MM_ARGS", "key must be a string");
    v = mm_glob_ver(key);
    mm_freestr(ctx, key);
    return mm_d(ctx, (double)v);
}

static MBJSValue mm_global_delete(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t n = 0;
    const char *key;
    int r;
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "globalDelete(key)");
    key = mm_cstr(ctx, argv[0], &n);
    if (!key) return mm_throw(ctx, "MM_ARGS", "key must be a string");
    r = mm_glob_del(key);
    mm_freestr(ctx, key);
    if (r != 0) return mm_throw(ctx, "MM_REV", "no such global");
    return api.ParseJSON(ctx, "true", 4, "mochimulti");
}

static MBJSValue mm_global_keys(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first = 1;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_sb_add(&b, "[");
    mm_rw_read_enter(&g_gw);
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        if (!mm_glob_alive(&g_globals[i])) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_jstr(&b, g_globals[i].key);
    }
    mm_rw_read_leave(&g_gw);
    mm_sb_add(&b, "]");
    out = mm_dump(ctx, b.p);
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_global_snapshot(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first = 1;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_sb_add(&b, "{");
    mm_rw_read_enter(&g_gw);
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        if (!mm_glob_alive(&g_globals[i])) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_jstr(&b, g_globals[i].key);
        mm_sb_add(&b, ":");
        if (g_globals[i].json) mm_sb_add(&b, g_globals[i].json);
        else mm_sb_add(&b, "null");
    }
    mm_rw_read_leave(&g_gw);
    mm_sb_add(&b, "}");
    out = mm_dump(ctx, b.p);
    mm_sb_free(&b);
    return out;
}

/* ------------------------------------------------------------------ */
/* exports: limits, inventory, stats                                   */
/* ------------------------------------------------------------------ */
static MBJSValue mm_limits_fn(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    (void)this_val; (void)argc; (void)argv;
    mm_sb_init(&b);
    mm_limits_json(&b);
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_set_limits(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    size_t vals[12];
    int present[12];
    const char *keys[12];
    size_t *fields[12];
    int i, r;
    char msg[160];
    (void)this_val;
    if (argc < 1) return mm_throw(ctx, "MM_ARGS", "setLimits(object)");
    if (!MBJS_IsObject(argv[0]) || MBJS_IsNull(argv[0]))
        return mm_throw(ctx, "MM_ARGS", "setLimits expects an object");
    /* 'enabled' may only be confirmed, never switched off: turning the
     * governor off at runtime would silently stop the watchdog and the
     * limits, so enabled:false is rejected. enabled:true is idempotent. */
    {
        MBJSValue en = api.GetPropertyStr(ctx, argv[0], "enabled");
        int there = !api.HasException(ctx) && !MBJS_IsUndefined(en);
        if (there) {
            int ok_true = MBJS_IsBool(en) && (MBJS_VALUE_GET_BOOL(en) != 0);
            api.FreeValue(ctx, en);
            if (!ok_true)
                return mm_throw(ctx, "MM_ARGS",
                                "the governor cannot be disabled at runtime ('enabled' is read-only)");
        } else {
            api.FreeValue(ctx, en);
        }
    }
    /* reject keys we do not understand: a typo in a safety limit must not be
     * swallowed. Falls back to value validation only if the engine cannot
     * enumerate the object (should not happen on the supported hosts). */
    if (api.GetOwnPropertyNames && api.AtomToCString && api.FreePropertyEnum) {
        MBJSPropertyEnum *tab = NULL;
        uint32_t plen = 0, i;
        int rc = api.GetOwnPropertyNames(ctx, &tab, &plen, argv[0], 1 /* STRING_MASK */);
        if (rc == 0 && tab) {
            for (i = 0; i < plen; i++) {
                const char *k = api.AtomToCString(ctx, NULL, tab[i].atom);
                if (k && !mm_is_limit_key(k)) {
                    char m[160];
                    snprintf(m, sizeof(m), "unknown limit '%s'", k);
                    mm_freestr(ctx, k);
                    api.FreePropertyEnum(ctx, tab, plen);
                    return mm_throw(ctx, "MM_ARGS", m);
                }
                if (k) mm_freestr(ctx, k);
            }
            api.FreePropertyEnum(ctx, tab, plen);
        }
    }

    keys[0] = "maxThreads";      fields[0] = &g_lim.max_threads;
    keys[1] = "maxWorkers";      fields[1] = &g_lim.max_workers;
    keys[2] = "maxContexts";     fields[2] = &g_lim.max_contexts;
    keys[3] = "maxMutexes";      fields[3] = &g_lim.max_mutexes;
    keys[4] = "maxMessages";     fields[4] = &g_lim.max_messages;
    keys[5] = "maxIoJobs";       fields[5] = &g_lim.max_io_jobs;
    keys[6] = "workerMemBytes";  fields[6] = &g_lim.worker_mem_bytes;
    keys[7] = "workerStackBytes";fields[7] = &g_lim.worker_stack_bytes;
    keys[8] = "workerTimeoutMs"; fields[8] = &g_lim.worker_timeout_ms;
    keys[9] = "workerBudgetBytes";fields[9] = &g_lim.worker_budget_bytes;
    keys[10] = "lockTimeLimitUs";fields[10] = &g_lim.lock_time_limit_us;
    keys[11] = "killGraceMs";    fields[11] = &g_lim.kill_grace_ms;
    /* read every value BEFORE taking the arbiter lock: GetPropertyStr can run
     * a JS getter, and a getter must not be able to re-enter the governor */
    for (i = 0; i < 12; i++) {
        r = mm_obj_limit(ctx, argv[0], keys[i], &vals[i]);
        if (r < 0) {
            snprintf(msg, sizeof(msg), "%s must be a finite number >= 0", keys[i]);
            return mm_throw(ctx, "MM_ARGS", msg);
        }
        present[i] = r;
    }
    mm_mutex_enter(&g_lock);
    for (i = 0; i < 12; i++) if (present[i]) *fields[i] = vals[i];
    if (g_lim.max_workers > MM_MAX_WORKERS) g_lim.max_workers = MM_MAX_WORKERS;
    if (g_lim.max_threads > MM_MAX_WORKERS) g_lim.max_threads = MM_MAX_WORKERS;
    if (g_lim.max_contexts > MM_MAX_CONTEXTS) g_lim.max_contexts = MM_MAX_CONTEXTS;
    if (g_lim.max_mutexes > MM_MAX_LOCKS) g_lim.max_mutexes = MM_MAX_LOCKS;
    if (g_lim.max_messages > MM_INBOX) g_lim.max_messages = MM_INBOX;
    if (g_lim.max_io_jobs > MM_IOQUEUE) g_lim.max_io_jobs = MM_IOQUEUE;
    mm_mutex_leave(&g_lock);
    {
        mm_sb b;
        mm_sb_init(&b);
        mm_limits_json(&b);
        {
            MBJSValue out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
            mm_sb_free(&b);
            return out;
        }
    }
}

static MBJSValue mm_inventory(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    int i, first;
    (void)this_val; (void)argc; (void)argv;
    mm_watchdog_run(-1);
    mm_sb_init(&b);
    mm_sb_add(&b, "{\"limits\":");
    { mm_sb l; mm_sb_init(&l); mm_limits_json(&l); mm_sb_add(&b, l.p ? l.p : "{}"); mm_sb_free(&l); }
    mm_sb_addf(&b, ",\"usage\":{\"threads\":%zu,\"workers\":%zu,\"contexts\":%zu,\"mutexes\":%zu,\"messages\":%zu,\"ioJobs\":%zu}",
               g_use.threads, g_use.workers, g_use.contexts, g_use.mutexes, g_use.messages, g_use.io_jobs);
    mm_sb_addf(&b, ",\"violations\":%lld,\"ops\":%lld,\"hardKills\":%lld",
               (long long)g_violations, (long long)g_total_ops, (long long)g_hard_kills);
    mm_sb_addf(&b, ",\"ioMode\":%d,\"cores\":%d", g_io_mode, mm_cpu_count());
    mm_sb_add(&b, ",\"workers\":[");
    first = 1;
    for (i = 0; i < MM_MAX_WORKERS; i++) {
        if (!g_workers[i].used) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_addf(&b, "{\"id\":%d,\"dead\":%s,\"revoked\":%s,\"running\":%s,\"reason\":%d,\"queued\":%d}",
                   g_workers[i].id, g_workers[i].dead ? "true" : "false",
                   g_workers[i].revoked ? "true" : "false",
                   g_workers[i].running ? "true" : "false",
                   g_workers[i].reason, g_workers[i].inbox_count);
    }
    mm_sb_add(&b, "],\"mutexes\":[");
    first = 1;
    for (i = 0; i < MM_MAX_LOCKS; i++) {
        if (!g_locks[i].used) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_addf(&b, "{\"id\":%d", g_locks[i].id);
        mm_sb_add(&b, ",\"name\":"); mm_sb_jstr(&b, g_locks[i].name);
        mm_sb_addf(&b, ",\"held\":%s,\"owner\":%d,\"strikes\":%llu}", g_locks[i].held ? "true" : "false",
                   g_locks[i].owner, (unsigned long long)g_locks[i].strikes);
    }
    mm_sb_add(&b, "],\"globals\":[");
    first = 1;
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        if (!mm_glob_alive(&g_globals[i])) continue;
        if (!first) mm_sb_add(&b, ",");
        first = 0;
        mm_sb_jstr(&b, g_globals[i].key);
    }
    mm_sb_add(&b, "]}");
    MM_T("inventory json (%zu): %s\n", b.len, b.p ? b.p : "(null)");
    out = b.p ? api.ParseJSON(ctx, b.p, b.len, "mochimulti") : MBJS_EXCEPTION;
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_stats(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    mm_sb b;
    MBJSValue out;
    (void)this_val; (void)argc; (void)argv;
    g_total_ops++;
    mm_sb_init(&b);
    mm_sb_addf(&b, "{\"threads\":%zu,\"workers\":%zu,\"contexts\":%zu,\"mutexes\":%zu,\"messages\":%zu,\"ioJobs\":%zu",
               g_use.threads, g_use.workers, g_use.contexts, g_use.mutexes, g_use.messages, g_use.io_jobs);
    mm_sb_addf(&b, ",\"violations\":%lld,\"ops\":%lld,\"hardKills\":%lld,\"ioMode\":%d,\"cores\":%d}",
               (long long)g_violations, (long long)g_total_ops,
               (long long)g_hard_kills, g_io_mode, mm_cpu_count());
    out = mm_dump(ctx, b.p);
    mm_sb_free(&b);
    return out;
}

static MBJSValue mm_watchdog_fn(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int ok, t = -1, killed;
    (void)this_val;
    if (argc >= 1) { int v = mm_arg_size(ctx, argv[0], 0, &ok); if (ok) t = v; }
    killed = mm_watchdog_run(t);
    return mm_i(ctx, killed);
}

static MBJSValue mm_error_codes(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    (void)this_val; (void)argc; (void)argv;
    return mm_dump(ctx,
        "{\"MM_WLE\":\"Worker Limit Exceeded\","
        "\"MM_TLE\":\"Thread Limit Exceeded\","
        "\"MM_CLE\":\"Context Limit Exceeded\","
        "\"MM_MxLE\":\"Mutex Limit Exceeded / time limit / wrong owner\","
        "\"MM_MLE\":\"Message Limit Exceeded\","
        "\"MM_IOLE\":\"IO Job Limit Exceeded\","
        "\"MM_WKE\":\"Worker killed (timeout, budget, revoke, terminate)\","
        "\"MM_REV\":\"access revoked\","
        "\"MM_ARGS\":\"argument error\","
        "\"MM_TIMEOUT\":\"ioAwait / worker online timed out\"}");
}

static MBJSValue mm_reset(MBJSContext *ctx, MBJSValueConst this_val, int argc, MBJSValueConst *argv)
{
    int i;
    (void)this_val; (void)argc; (void)argv;
    mm_mutex_enter(&g_lock);
    if (g_use.workers) { mm_mutex_leave(&g_lock); return mm_throw(ctx, "MM_WKE", "cannot reset while workers are alive"); }
    for (i = 0; i < MM_INBOX; i++) {
        if (g_inbox[i].used) { free(g_inbox[i].json); g_inbox[i].json = NULL; g_inbox[i].used = 0; }
    }
    g_inbox_count = 0;
    g_use.messages = 0;
    for (i = 0; i < MM_MAX_LOCKS; i++) {
        if (g_locks[i].used) { free(g_locks[i].name); memset(&g_locks[i], 0, sizeof(g_locks[i])); }
    }
    g_use.mutexes = 0;
    mm_mutex_leave(&g_lock);
    mm_rw_write_enter(&g_gw);
    for (i = 0; i < MM_GLOBAL_MAX; i++) {
        if (g_globals[i].used) { free(g_globals[i].key); free(g_globals[i].json); memset(&g_globals[i], 0, sizeof(g_globals[i])); }
    }
    g_glob_version++;
    mm_rw_write_leave(&g_gw);
    return api.ParseJSON(ctx, "true", 4, "mochimulti");
}

/* ------------------------------------------------------------------ */
/* module export table                                                 */
/* ------------------------------------------------------------------ */
static const MBJSCFunctionListEntry mm_tab[] = {
    MBJS_CFUNC_DEF("version", 0, mm_version),
    MBJS_CFUNC_DEF("hostInfo", 0, mm_host_info),
    MBJS_CFUNC_DEF("cores", 0, mm_cores),
    MBJS_CFUNC_DEF("poolNew", 3, mm_pool_new),
    MBJS_CFUNC_DEF("poolPost", 3, mm_pool_post),
    MBJS_CFUNC_DEF("broadcast", 2, mm_pool_broadcast),
    MBJS_CFUNC_DEF("poll", 1, mm_poll),
    MBJS_CFUNC_DEF("poolTerminate", 1, mm_pool_terminate),
    MBJS_CFUNC_DEF("poolSize", 1, mm_pool_size),
    MBJS_CFUNC_DEF("workerKill", 3, mm_worker_kill_fn),
    MBJS_CFUNC_DEF("workers", 0, mm_workers_list),
    MBJS_CFUNC_DEF("reply", 1, mm_reply),
    MBJS_CFUNC_DEF("contexts", 0, mm_contexts),
    MBJS_CFUNC_DEF("contextRevoke", 2, mm_context_revoke),
    MBJS_CFUNC_DEF("mutexNew", 2, mm_mutex_new),
    MBJS_CFUNC_DEF("mutexDelete", 1, mm_mutex_delete),
    MBJS_CFUNC_DEF("mutexAcquire", 2, mm_mutex_acquire),
    MBJS_CFUNC_DEF("mutexRelease", 1, mm_mutex_release),
    MBJS_CFUNC_DEF("mutexes", 0, mm_mutexes_list),
    MBJS_CFUNC_DEF("ioMode", 0, mm_io_mode_fn),
    MBJS_CFUNC_DEF("ioSetMode", 1, mm_io_set_mode),
    MBJS_CFUNC_DEF("ioRead", 2, mm_io_read),
    MBJS_CFUNC_DEF("ioWrite", 3, mm_io_write),
    MBJS_CFUNC_DEF("ioAwait", 2, mm_io_await),
    MBJS_CFUNC_DEF("ioCancel", 1, mm_io_cancel),
    MBJS_CFUNC_DEF("ioStat", 1, mm_io_stat),
    MBJS_CFUNC_DEF("globalSet", 3, mm_global_set),
    MBJS_CFUNC_DEF("globalGet", 1, mm_global_get),
    MBJS_CFUNC_DEF("globalVersion", 1, mm_global_version),
    MBJS_CFUNC_DEF("globalDelete", 1, mm_global_delete),
    MBJS_CFUNC_DEF("globalKeys", 0, mm_global_keys),
    MBJS_CFUNC_DEF("globalSnapshot", 0, mm_global_snapshot),
    MBJS_CFUNC_DEF("limits", 0, mm_limits_fn),
    MBJS_CFUNC_DEF("setLimits", 1, mm_set_limits),
    MBJS_CFUNC_DEF("inventory", 0, mm_inventory),
    MBJS_CFUNC_DEF("stats", 0, mm_stats),
    MBJS_CFUNC_DEF("watchdog", 1, mm_watchdog_fn),
    MBJS_CFUNC_DEF("errorCodes", 0, mm_error_codes),
    MBJS_CFUNC_DEF("reset", 0, mm_reset)
};

/* guard the count against adding an entry and forgetting to bump it */
_Static_assert(sizeof(mm_tab) / sizeof(mm_tab[0]) == MM_TAB_LEN,
               "MM_TAB_LEN must equal the number of MBJS_CFUNC_DEF entries");