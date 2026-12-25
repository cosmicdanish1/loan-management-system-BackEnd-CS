# Full API test

Runs every route on an isolated copy. It never touches the real database, sends no message and opens no ticket
(outbound network is blocked by `netguard.js`).

1. `bash prepare.sh` (copies the databases, builds into `dist-apitest/`)
2. `node start-test-server.js` (port 3011)
3. `ADMIN_USER=... ADMIN_PASS=... node setup-users.js` (first time; test users and passwords are in `test-users.json`)
4. `node sweep.js` then the scenario files `s-*.js`, then `node coverage.js` and `node report.js`
5. `node confirm.js` re-checks the bugs found on 25 Dec 2026
6. Afterwards drop the two `EMP_APITest_1225*` databases and delete `dist-apitest/`.

The scenarios use fixed member numbers and year codes from the 25 Dec 2026 data; after a fresh `prepare.sh`
adjust them in the `s-*.js` files. `sweep.js` refuses to run against anything but port 3011.
