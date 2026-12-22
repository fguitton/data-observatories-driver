// Compose health check for the local MongoDB: initiate the single-member replica set once, then
// report healthy when it is the writable primary. A file, because some engines split the check's
// command at spaces, which cuts an inline script down to its first word.
const hello = db.hello();
if (!hello.setName && !hello.isWritablePrimary) {
    try {
        rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'localhost:27017' }] });
    } catch (e) {
        if (e.codeName !== 'AlreadyInitialized') throw e;
    }
}
quit(db.hello().isWritablePrimary ? 0 : 1);
