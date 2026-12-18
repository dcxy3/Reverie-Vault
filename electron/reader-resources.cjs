const crypto = require("node:crypto");

const urlPrefix = "reverie-reader://media/";
const tokenVersion = "v1.";
const additionalData = Buffer.from("Reverie Vault reader resource v1");
const maxTokenLength = 512 * 1024;
const mimeTypes = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/avif",
  "application/pdf", "application/octet-stream"
]);

function resourceDescriptor(resource) {
  if (!resource || typeof resource !== "object" || !mimeTypes.has(resource.mime)) throw new Error("Invalid reader resource");
  const isPath = value => typeof value === "string" && value.length > 0 && !value.includes("\0");
  if (resource.kind === "file" && isPath(resource.filePath)) {
    return { kind: "file", filePath: resource.filePath, mime: resource.mime };
  }
  if (resource.kind === "archive" && isPath(resource.archivePath) && isPath(resource.entryName)) {
    return { kind: "archive", archivePath: resource.archivePath, entryName: resource.entryName, mime: resource.mime };
  }
  throw new Error("Invalid reader resource");
}

function createReaderResourceUrls() {
  let key = crypto.randomBytes(32);
  return {
    issue(resource) {
      // Authenticated, opaque capability URLs need no page-count-limited Map.
      // Only paths issued by this process can be decrypted; paths stay private.
      const descriptor = resourceDescriptor(resource);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(additionalData);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(descriptor), "utf8"), cipher.final()]);
      const token = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
      if (token.length > maxTokenLength) throw new Error("阅读资源路径过长");
      return urlPrefix + tokenVersion + token;
    },
    resolve(resourceUrl) {
      try {
        const url = new URL(resourceUrl);
        if (url.protocol !== "reverie-reader:" || url.host !== "media" || url.username || url.password || url.search || url.hash) return null;
        const segment = url.pathname.slice(1);
        if (!segment.startsWith(tokenVersion)) return null;
        const token = segment.slice(tokenVersion.length);
        if (token.length > maxTokenLength || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
        const packed = Buffer.from(token, "base64url");
        if (packed.length <= 28 || packed.toString("base64url") !== token) return null;
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, packed.subarray(0, 12));
        decipher.setAAD(additionalData);
        decipher.setAuthTag(packed.subarray(12, 28));
        const cleartext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
        return resourceDescriptor(JSON.parse(cleartext.toString("utf8")));
      } catch {
        return null;
      }
    },
    clear() {
      // Window/app lifecycle only: never invalidate another chapter or iframe
      // just because a new book was opened or a file watcher refreshed it.
      key.fill(0);
      key = crypto.randomBytes(32);
    }
  };
}

module.exports = { createReaderResourceUrls };
