import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const KIND = 'file';

function publicShape(item) {
  return {
    id: item.id,
    object: KIND,
    bytes: item.bytes,
    created_at: item.created_at,
    filename: item.filename,
    purpose: item.purpose,
    status: 'processed',
    status_details: null,
  };
}

export class FileStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.indexPath = path.join(dir, 'index.json');
    this.items = new Map();
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
      for (const item of parsed) {
        if (item?.id) this.items.set(item.id, item);
      }
    } catch {
      /* first run */
    }
  }

  save() {
    const temp = `${this.indexPath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...this.items.values()], null, 2));
    fs.renameSync(temp, this.indexPath);
  }

  filePath(id) {
    if (!/^file-[a-f0-9]{24}$/.test(String(id))) throw new Error('Invalid file id');
    return path.join(this.dir, `${id}.bin`);
  }

  add({ buffer, filename, mimeType = 'application/octet-stream', purpose = 'assistants', upstreamId = null, accountId = null, source = 'upload' }) {
    const id = `file-${crypto.randomBytes(12).toString('hex')}`;
    fs.writeFileSync(this.filePath(id), buffer);
    const item = {
      id,
      bytes: buffer.length,
      created_at: Math.floor(Date.now() / 1000),
      filename: filename || `${id}.bin`,
      purpose,
      mime_type: mimeType,
      upstream_id: upstreamId,
      account_id: accountId,
      source,
    };
    this.items.set(id, item);
    this.save();
    return { item, public: publicShape(item) };
  }

  get(id) {
    return this.items.get(id) ?? null;
  }

  list() {
    return [...this.items.values()].sort((a, b) => b.created_at - a.created_at);
  }

  read(id) {
    const item = this.get(id);
    if (!item) return null;
    try {
      return fs.readFileSync(this.filePath(id));
    } catch {
      return null;
    }
  }

  update(id, patch) {
    const item = this.get(id);
    if (!item) return null;
    Object.assign(item, patch);
    this.save();
    return item;
  }

  remove(id) {
    const item = this.get(id);
    if (!item) return false;
    this.items.delete(id);
    this.save();
    try {
      fs.unlinkSync(this.filePath(id));
    } catch {
      /* already gone */
    }
    return true;
  }

  toPublic(item) {
    return publicShape(item);
  }
}
