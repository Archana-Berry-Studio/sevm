cmake_minimum_required(VERSION 3.16)
project(mb_mochijsnative C)

# mochijsnative — native-first MochiBerry module, MERGED build.
# Builds lib/mochijsnative_x86_64.dll (or .so / .dylib) from native/mochijsnative.c
# AND native/mochimulti.c + libdynalib, so ONE DLL carries both the mochijsnative
# meta-programming ABI and the whole mochimulti governor surface.
#
# The plugin resolves all MBJS_* runtime symbols from the host engine at load
# time, so it must NOT link against mbjs.exe (importing it fails with error 126
# on Windows). Add -IE:/bcf/mochiberry (or the equivalent engine include dir)
# so mbjs_runtime.h / MBJS headers are visible.
#
# libdynalib (dynalib.c / dynalib_abi.c / dynalib_trampoline.c) is referenced
# from DYNALIB_DIR because it lives outside this module in the SEVM checkout.

set(NAME mochijsnative)
set(ARCH x86_64)
set(INC_DIR "${CMAKE_CURRENT_SOURCE_DIR}/include")
set(DYNALIB_DIR "$ENV{DYNALIB_DIR}")
if(NOT DYNALIB_DIR)
  set(DYNALIB_DIR "E:/sevm/libdynalib")
endif()
# point this at the engine headers:
set(MBJS_INC "$ENV{MBJS_INC}")
if(NOT MBJS_INC)
  set(MBJS_INC "E:/bcf/mochiberry;E:/sevm/native")
endif()

add_library(mb_${NAME} SHARED
  native/${NAME}.c
  native/mochimulti.c
  ${DYNALIB_DIR}/dynalib.c
  ${DYNALIB_DIR}/dynalib_abi.c
  ${DYNALIB_DIR}/dynalib_trampoline.c)
target_include_directories(mb_${NAME} PRIVATE ${MBJS_INC} ${INC_DIR} ${DYNALIB_DIR})
# the merge: mochijsnative registers the mochimulti export table in its module
target_compile_definitions(mb_${NAME} PRIVATE
  MBJS_NG_MODULE_BUILD
  MM_MERGE_MOCHIMULTI
  MM_MERGE_INTO_MOCHIJSNATIVE)

set_target_properties(mb_${NAME} PROPERTIES
  PREFIX ""
  OUTPUT_NAME "${NAME}_${ARCH}"
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib"
  ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/lib")

if(MSVC)
  target_compile_definitions(mb_${NAME} PRIVATE MBJS_BUILD)
  target_link_libraries(mb_${NAME} PRIVATE bcrypt.lib winhttp.lib)
endif()
if(WIN32 AND NOT MSVC)
  target_link_libraries(mb_${NAME} PRIVATE bcrypt winhttp)
  # this DLL starts real OS threads: every dependency must be static
  target_link_options(mb_${NAME} PRIVATE -static -static-libgcc)
endif()