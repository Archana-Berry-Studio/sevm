cmake_minimum_required(VERSION 3.16)
project(mb_mochimulti C)

# mochimulti — native-first MochiBerry module: multicore worker threads,
# blocking + non-blocking IO, process-global key registry, native mutex
# arbiter and a fail-closed resource governor.
#
# The plugin resolves all MBJS_* runtime symbols from the host engine at load
# time, so it must NOT link against mbjs.exe (importing it fails with error 126
# on Windows). MBJS_INC must cover both the engine headers and this repo's
# native/ dir (mbjs_runtime.h lives in E:/sevm/native, NOT in the engine dir).

set(NAME mochimulti)
set(ARCH x86_64)
# point this at the engine headers:
set(MBJS_INC "$ENV{MBJS_INC}")
if(NOT MBJS_INC)
  set(MBJS_INC "E:/bcf/mochiberry;E:/sevm/native")
endif()

add_library(mb_${NAME} SHARED native/${NAME}.c)
target_include_directories(mb_${NAME} PRIVATE ${MBJS_INC})
target_compile_definitions(mb_${NAME} PRIVATE MBJS_NG_MODULE_BUILD)

set_target_properties(mb_${NAME} PROPERTIES
  PREFIX ""
  OUTPUT_NAME "${NAME}_${ARCH}"
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib"
  ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib")

# This plugin starts real OS threads, so every dependency must be linked
# statically: a DLL that imports libgcc_s / libwinpthread / libmcfgthread
# fails LoadLibraryA with error 126 even though the file is present.
if(MSVC)
  target_compile_definitions(mb_${NAME} PRIVATE MBJS_BUILD)
elseif(WIN32)
  target_link_options(mb_${NAME} PRIVATE -static -static-libgcc)
endif()