# Fake notification channel

This channel exists for the platform's own tests. It sends nothing anywhere: every message it is
given is kept in memory for the test to read.

1. Add the host you name in its configuration to `APP_INTEGRATION_HOSTS`.
2. Paste any password and signing key. It is sealed and never shown again; the screen says *set* and when.
3. Press *Send test*.
