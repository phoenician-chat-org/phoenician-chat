cmake_minimum_required(VERSION 3.16)
project(simplex_phoenician_native C)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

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
if(ANDROID AND NOT NODE_LIBRARY)
  message(FATAL_ERROR "Android: pass -DNODE_LIBRARY=.../libnode.so")
endif()

set(SIMPLEX_ADDON_OUTPUT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../build CACHE PATH "where simplex.node is written")
set(LIBSIMPLEX_DIR ${SIMPLEX_ADDON_OUTPUT_DIR}/libsimplex CACHE PATH "scripts/fetch-libsimplex.sh output")
if(NOT EXISTS ${LIBSIMPLEX_DIR}/libsimplex.so)
  message(FATAL_ERROR "no libsimplex.so in ${LIBSIMPLEX_DIR}; run scripts/fetch-libsimplex.sh")
endif()

add_library(simplex_addon MODULE addon.c)
set_target_properties(simplex_addon PROPERTIES
  PREFIX ""
  OUTPUT_NAME simplex
  SUFFIX ".node"
  C_VISIBILITY_PRESET hidden
  LIBRARY_OUTPUT_DIRECTORY ${SIMPLEX_ADDON_OUTPUT_DIR}
)
target_compile_definitions(simplex_addon PRIVATE NAPI_VERSION=8 NODE_GYP_MODULE_NAME=simplex)
target_compile_options(simplex_addon PRIVATE -Wall -Wextra -Werror=implicit-function-declaration)
target_include_directories(simplex_addon PRIVATE ${NODE_API_INCLUDE_DIR})
target_link_options(simplex_addon PRIVATE -Wl,--as-needed)
if(ANDROID)
  target_link_libraries(simplex_addon PRIVATE ${NODE_LIBRARY} dl)
  target_link_options(simplex_addon PRIVATE -Wl,-z,max-page-size=16384)
else()
  target_link_libraries(simplex_addon PRIVATE dl pthread)
endif()
