cmake_minimum_required(VERSION 3.22.1)

# Node itself is a shared library, dlopen'd by Android's linker when this bridge
# is loaded. Nothing here re-implements Node: the bridge only turns a Java call
# into `node::Start`, on its own thread.
add_library(veyra_node SHARED veyra_node.cpp)

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES IMPORTED_LOCATION
  ${CMAKE_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so)

target_include_directories(veyra_node PRIVATE ${CMAKE_SOURCE_DIR}/libnode/include/node)

find_library(log-lib log)

target_link_libraries(veyra_node libnode ${log-lib} android)
