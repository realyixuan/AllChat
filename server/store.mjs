import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createSeed } from './seed.mjs';
import { now } from './util.mjs';

const MAX_MESSAGES_PER_ROOM = 2_000;

/**
 * Tiny JSON store tuned for a team chat: in-memory reads, debounced atomic writes.
 * The interface is deliberately narrow so it can be swapped for SQLite later.
 */
export class Store {
  constructor({ dataDir, projectRoot, opencode = null, seed = true }) {
    this.dataDir = dataDir;
    this.projectRoot = projectRoot;
    this.file = path.join(dataDir, 'store.json');
    this.data = null;
    this.opencode = opencode;
    this.shouldSeed = seed;
    this.flushTimer = null;
    this.writing = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      this.data = JSON.parse(raw);
      this.data.users ||= [];
      this.data.rooms ||= [];
      this.data.messages ||= {};
      this.data.meta ||= {};
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!this.shouldSeed) throw new Error('Store file missing and seeding disabled');
      this.data = createSeed({ projectRoot: this.projectRoot, opencode: this.opencode });
      await this.flush();
    }
    return this;
  }

  async reset() {
    this.data = createSeed({ projectRoot: this.projectRoot, opencode: this.opencode });
    await this.flush();
  }

  get users() {
    return this.data.users;
  }

  get rooms() {
    return this.data.rooms;
  }

  userById(id) {
    return this.data.users.find((u) => u.id === id) || null;
  }

  userByHandle(handle) {
    const needle = String(handle || '').toLowerCase();
    return this.data.users.find((u) => u.handle.toLowerCase() === needle) || null;
  }

  roomById(id) {
    return this.data.rooms.find((r) => r.id === id) || null;
  }

  addUser(user) {
    this.data.users.push(user);
    this.save();
    return user;
  }

  updateUser(id, patch) {
    const user = this.userById(id);
    if (!user) return null;
    Object.assign(user, patch);
    this.save();
    return user;
  }

  removeUser(id) {
    const index = this.data.users.findIndex((u) => u.id === id);
    if (index === -1) return false;
    this.data.users.splice(index, 1);
    for (const room of this.data.rooms) {
      room.memberIds = room.memberIds.filter((memberId) => memberId !== id);
    }
    this.save();
    return true;
  }

  addRoom(room) {
    this.data.rooms.push(room);
    this.data.messages[room.id] ||= [];
    this.save();
    return room;
  }

  updateRoom(id, patch) {
    const room = this.roomById(id);
    if (!room) return null;
    Object.assign(room, patch, { updatedAt: now() });
    this.save();
    return room;
  }

  removeRoom(id) {
    const index = this.data.rooms.findIndex((r) => r.id === id);
    if (index === -1) return false;
    this.data.rooms.splice(index, 1);
    delete this.data.messages[id];
    this.save();
    return true;
  }

  messagesFor(roomId) {
    return this.data.messages[roomId] || [];
  }

  addMessage(message) {
    const list = this.data.messages[message.roomId] || (this.data.messages[message.roomId] = []);
    list.push(message);
    if (list.length > MAX_MESSAGES_PER_ROOM) {
      list.splice(0, list.length - MAX_MESSAGES_PER_ROOM);
    }
    const room = this.roomById(message.roomId);
    if (room) {
      room.updatedAt = message.createdAt;
      room.lastMessageAt = message.createdAt;
    }
    this.save();
    return message;
  }

  lastMessage(roomId) {
    const list = this.messagesFor(roomId);
    return list.length ? list[list.length - 1] : null;
  }

  roomSummaries() {
    return this.data.rooms.map((room) => ({
      ...room,
      lastMessage: this.lastMessage(room.id),
    }));
  }

  findDm(userA, userB) {
    return (
      this.data.rooms.find(
        (room) =>
          room.type === 'dm' &&
          room.memberIds.length === 2 &&
          room.memberIds.includes(userA) &&
          room.memberIds.includes(userB),
      ) || null
    );
  }

  save() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, 150);
    this.flushTimer.unref?.();
  }

  async flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const payload = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.tmp`;
    this.writing = this.writing.then(async () => {
      await fs.writeFile(tmp, payload, { mode: 0o600 });
      await fs.rename(tmp, this.file);
      await fs.chmod(this.file, 0o600).catch(() => {});
    });
    await this.writing;
  }

  async close() {
    await this.flush();
  }
}
