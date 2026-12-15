/**
 * A ready-made preview Worker module: use `node_modules/@crvouga/emulates-preview/dist/worker-entry.js`
 * as a wrangler config's `main` (or `emulates-preview wrangler-config` writes it for you).
 */
import { createPreviewWorker } from "./worker.js"

export default createPreviewWorker()
