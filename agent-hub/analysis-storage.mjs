const MAX_DATASET_BYTES = 20 * 1024 * 1024;
const FILE_ID = /^[a-f0-9-]{36}$/i;

/**
 * Adapter for Onion Core's existing Telegram Cloud Storage service.
 * The service owns bot credentials, Telegram file IDs, channel verification,
 * and metadata indexing. Analysis jobs only receive opaque storage UUIDs and
 * sanitized metadata; they never handle Telegram credentials or raw Telegram IDs.
 */
export function createAnalysisStorageAdapter({ getFileRecord, downloadFile }) {
  if (typeof getFileRecord !== "function" || typeof downloadFile !== "function") {
    throw new TypeError("Onion Core Telegram Cloud Storage adapter requires metadata and download functions.");
  }

  return {
    async getDataset(env, id) {
      if (typeof id !== "string" || !FILE_ID.test(id)) {
        throw new Error("A valid Onion Core storage file ID is required.");
      }
      const record = await getFileRecord(env, id);
      if (!record || record.id !== id) throw new Error("The Onion Core storage file record is unavailable.");
      const size = Number(record.size);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DATASET_BYTES) {
        throw new Error("The dataset exceeds the 20 MiB Onion Core analysis download limit.");
      }
      if (typeof record.filename !== "string" || !record.filename || record.filename.length > 255) {
        throw new Error("The Onion Core storage filename is invalid.");
      }
      return {
        id,
        filename: record.filename,
        mimeType: typeof record.mimeType === "string" ? record.mimeType : "application/octet-stream",
        size
      };
    },

    async downloadDataset(env, id) {
      if (typeof id !== "string" || !FILE_ID.test(id)) {
        throw new Error("A valid Onion Core storage file ID is required.");
      }
      const response = await downloadFile(id, env);
      if (!(response instanceof Response)) throw new Error("Onion Core storage returned an invalid dataset response.");
      if (!response.ok) return response;
      const declared = Number(response.headers.get("content-length") || 0);
      if (declared > MAX_DATASET_BYTES) {
        await response.body?.cancel();
        throw new Error("The dataset exceeds the 20 MiB Onion Core analysis download limit.");
      }
      return response;
    }
  };
}
