# Static toxcore + libsodium, so one tox.node works in Node and Electron (docs/DESIGN.md).

cmake_minimum_required(VERSION 3.16)
project(tox_phoenician_native C)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

# Only the core library: no AV, daemons, tests or tools.
foreach(opt ENABLE_SHARED BUILD_TOXAV DHT_BOOTSTRAP BOOTSTRAP_DAEMON UNITTEST
            AUTOTEST BUILD_MISC_TESTS BUILD_FUN_UTILS BUILD_FUZZ_TESTS
            EXPERIMENTAL_API)
  set(${opt} OFF CACHE BOOL "" FORCE)
endforeach()
set(ENABLE_STATIC ON CACHE BOOL "" FORCE)
add_subdirectory(../lib/c-toxcore toxcore EXCLUDE_FROM_ALL)

# Android passes the headers and libraries explicitly; elsewhere the `node` on PATH comes first.
if(NOT ANDROID AND NOT NODE_API_INCLUDE_DIR)
  find_program(NODE_EXECUTABLE node)
  if(NODE_EXECUTABLE)
    execute_process(
      COMMAND ${NODE_EXECUTABLE} -p "require('path').resolve(process.execPath, '../../include/node')"
      OUTPUT_VARIABLE NODE_RUNNING_INCLUDE_DIR
      OUTPUT_STRIP_TRAILING_WHITESPACE)
  endif()
endif()
find_path(NODE_API_INCLUDE_DIR node_api.h
  HINTS ${NODE_RUNNING_INCLUDE_DIR}
  PATHS /usr/include/node /usr/local/include/node
  REQUIRED)
find_library(SODIUM_STATIC NAMES libsodium.a REQUIRED)
if(ANDROID AND NOT NODE_LIBRARY)
  message(FATAL_ERROR "Android: pass -DNODE_LIBRARY=.../libnode.so")
endif()

# Android builds go elsewhere so they never replace the Linux build/tox.node.
set(TOX_ADDON_OUTPUT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../build CACHE PATH "where tox.node is written")

add_library(tox_addon MODULE addon.c)
set_target_properties(tox_addon PROPERTIES
  PREFIX ""
  OUTPUT_NAME tox
  SUFFIX ".node"
  C_VISIBILITY_PRESET hidden
  LIBRARY_OUTPUT_DIRECTORY ${TOX_ADDON_OUTPUT_DIR})
target_compile_definitions(tox_addon PRIVATE NAPI_VERSION=8 NODE_GYP_MODULE_NAME=tox)
target_compile_options(tox_addon PRIVATE -Wall -Wextra -Werror=implicit-function-declaration)
target_include_directories(tox_addon PRIVATE
  ${NODE_API_INCLUDE_DIR}
  ${CMAKE_CURRENT_SOURCE_DIR}/../lib/c-toxcore/toxcore)
# Static libsodium before toxcore's shared one; --exclude-libs keeps the symbols private.
target_link_options(tox_addon PRIVATE -Wl,--exclude-libs,ALL -Wl,--as-needed)
if(ANDROID)
  # napi_* must come from a DT_NEEDED libnode.so (loaded RTLD_LOCAL). 16 KB pages for Android 15+.
  target_link_libraries(tox_addon PRIVATE toxcore_static ${SODIUM_STATIC} ${NODE_LIBRARY})
  target_link_options(tox_addon PRIVATE -Wl,-z,max-page-size=16384)
else()
  target_link_libraries(tox_addon PRIVATE toxcore_static ${SODIUM_STATIC} pthread)
endif()
