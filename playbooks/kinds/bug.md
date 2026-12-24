Something works differently than it should. Follow PStack's bundled `bug-fix` playbook.

- Reproduce it before you change anything. If you can't after a real try, report `waiting` with what you did and what you need.
- Fix the cause, not the place where it shows. Say in the pull request what the cause was.
- Commit the failing test first, then the fix.
- Look for the same mistake nearby. Fix it when it is the same cause; otherwise name it in the assessment's `notes`.
- Change nothing else. Title the pull request `fix(...)`.
