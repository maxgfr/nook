/**
 * The core talks to IndexedDB and pqbox. pqbox's WebAssembly runs as is in
 * Node; IndexedDB does not exist there. `fake-indexeddb/auto` installs
 * a spec-compliant implementation, which lets us test the real storage rather
 * than a test double that would lie about its behaviour.
 */
import 'fake-indexeddb/auto'
