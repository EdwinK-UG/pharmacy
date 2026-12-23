# Update validation builds two versions in the same workspace.
set(patches last-token workspace search)
if(VOICE_WINDOWS)
  list(PREPEND patches windows)
endif()
foreach(name IN LISTS patches)
  set(patch "${CMAKE_CURRENT_LIST_DIR}/${name}.patch")
  execute_process(COMMAND git apply --ignore-space-change --reverse --check "${patch}"
                  RESULT_VARIABLE already_applied ERROR_QUIET)
  if(NOT already_applied EQUAL 0)
    execute_process(COMMAND git apply --ignore-space-change "${patch}" COMMAND_ERROR_IS_FATAL ANY)
  endif()
endforeach()
