# The updater builds two versions in the same workspace. Accept a previously
# applied patch only when every hunk can be reversed cleanly.
set(patch "${CMAKE_CURRENT_LIST_DIR}/windows.patch")
execute_process(COMMAND git apply --ignore-space-change --reverse --check "${patch}"
                RESULT_VARIABLE already_applied ERROR_QUIET)
if(NOT already_applied EQUAL 0)
  execute_process(COMMAND git apply --ignore-space-change "${patch}" COMMAND_ERROR_IS_FATAL ANY)
endif()
