cmake_minimum_required(VERSION 3.16)
project(phoenician_bridge CXX)

if(NOT ANDROID)
  message(FATAL_ERROR "android/native is built for Android only (android/scripts/build-bridge.sh)")
endif()
if(NOT NODE_ROOT)
  message(FATAL_ERROR "pass -DNODE_ROOT=android/build/node/<abi>")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(phoenicianbridge SHARED bridge.cpp)
target_include_directories(phoenicianbridge PRIVATE ${NODE_ROOT}/include/node)
target_compile_definitions(phoenicianbridge PRIVATE NAPI_VERSION=8)
target_compile_options(phoenicianbridge PRIVATE -Wall -Wextra -fvisibility=hidden)
target_link_libraries(phoenicianbridge PRIVATE ${NODE_ROOT}/lib/libnode.so)
target_link_options(phoenicianbridge PRIVATE -Wl,-z,max-page-size=16384 -Wl,--exclude-libs,ALL)

# Development only (never in the APK): `node` for android/scripts/device-test.sh.
add_executable(node_cli node_cli.cpp)
set_target_properties(node_cli PROPERTIES OUTPUT_NAME node)
target_include_directories(node_cli PRIVATE ${NODE_ROOT}/include/node)
target_link_libraries(node_cli PRIVATE ${NODE_ROOT}/lib/libnode.so)
target_link_options(node_cli PRIVATE -Wl,-z,max-page-size=16384)
