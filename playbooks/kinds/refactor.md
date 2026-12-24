Better code that behaves the same. Follow PStack's bundled `refactoring` playbook.

- It is done when the code is as asked and everything a user or a caller can see is unchanged.
- Run the tests before you start. Where the code you will change has none, first commit tests that pin what it does now.
- Never change what a test expects to make it pass. A test that has to change means behaviour changed: undo it, or report `waiting` when the task can't be done without it.
- Report a bug you find in the assessment's `notes`; don't fix it here.
- The failing-test rule for bugs does not apply. Title the pull request `refactor(...)`.
