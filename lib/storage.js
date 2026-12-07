/**
 * Durable binding and task storage.
 *
 * Layout under the plugin's data directory (never inside the source or the
 * installed package):
 *
 *   <dataDir>/
 *     bindings/<sessionId>/binding.json    non-secret binding facts
 *     bindings/<sessionId>/jobs.json       task records for that session
 *     bindings/<sessionId>/listener.json   desired listener state (survives restart)
 *
 * Secrets are never written here. The app secret lives in the DSH credential
 * store, keyed per session, so this directory is safe to inspect and back up.
 *
 * Every write is atomic (temp file + rename) and owner-only on POSIX. A read
 * that finds a malformed file reports it instead of silently starting fresh,
 * because a silent reset would drop a user's binding without explanation.
 *
 * @module lib/storage
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Maximum tasks retained per binding; oldest replied tasks are trimmed first. */
const MAX_JOBS = 500

/** Session ids are UUIDs; refuse anything that could escape the data directory. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/**
 * Assert a session id is a safe single path segment.
 * @param {string} sessionId - candidate id.
 * @returns {string} the id.
 */
export function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error('Invalid session id for Feishu binding storage')
  }
  return sessionId
}

/**
 * Write a file atomically so a crash cannot leave a half-written document.
 *
 * Windows refuses `rename` onto a file another handle still has open (EPERM)
 * more readily than POSIX does, so a contended destination is retried briefly
 * and then replaced. The temporary file is always cleaned up.
 *
 * @param {string} path - destination path.
 * @param {unknown} value - JSON-serializable value.
 */
async function writeJsonAtomic(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  const text = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, path)
        return
      } catch (error) {
        const contended = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
        if (!contended || attempt >= 4) throw error
        // Give the other reader a moment, then retry the same atomic swap.
        await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Read one JSON document.
 * @param {string} path - source path.
 * @returns {Promise<{found: boolean, value: unknown}>} presence and parsed value.
 */
async function readJson(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false, value: undefined }
    throw error
  }
  try {
    return { found: true, value: JSON.parse(text) }
  } catch {
    // A malformed document is reported, not silently replaced: the user must
    // be able to see that their binding needs attention.
    throw new Error(`Feishu binding file is malformed: ${path}`)
  }
}

/** Validate a persisted binding document, returning null when unusable. */
function decodeBinding(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const {
    appId, botOpenId, botName, chatId, allowBotMentions, enabled, automationTier, deliveryMode,
    autoAcknowledge,
  } = raw
  if (typeof appId !== 'string' || !/^cli_[A-Za-z0-9_-]+$/.test(appId)) return null
  if (typeof botOpenId !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(botOpenId)) return null
  if (typeof chatId !== 'string' || !/^oc_[A-Za-z0-9_-]+$/.test(chatId)) return null
  return {
    appId,
    botOpenId,
    botName: typeof botName === 'string' ? botName : '',
    chatId,
    allowBotMentions: allowBotMentions === true,
    enabled: enabled === true,
    automationTier: ['A', 'B', 'S'].includes(automationTier) ? automationTier : 'A',
    // `queue` gives each group task its own turn, which is the safe default.
    // `steer` lets a new task join the turn already running.
    deliveryMode: deliveryMode === 'steer' ? 'steer' : 'queue',
    // When on, the plugin confirms receipt itself the moment a task arrives, so
    // the group sees an answer in under a second instead of waiting for the
    // model's first step. Off by default: this sends a message to a group.
    autoAcknowledge: autoAcknowledge === true,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
  }
}

/** Task lifecycle states, matching what the config page displays. */
export const JOB_STATUS = Object.freeze({
  /** Accepted from Feishu, not yet handed to the session. */
  received: 'received',
  /** Delivery was attempted; the message is in the session's inbox. */
  delivered: 'delivered',
  /** The agent read the task. */
  processing: 'processing',
  /** The agent acknowledged it in the thread. */
  acknowledged: 'acknowledged',
  /** At least one substantive reply was sent. */
  replied: 'replied',
  /** Delivery failed and needs a human decision. */
  deliveryError: 'delivery-error',
})

/** Validate one persisted job record. */
function decodeJob(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(raw.id)) return null
  if (typeof raw.messageId !== 'string' || !/^om_[A-Za-z0-9_-]{1,256}$/.test(raw.messageId)) return null
  if (!Object.values(JOB_STATUS).includes(raw.status)) return null
  return {
    id: raw.id,
    messageId: raw.messageId,
    rootId: typeof raw.rootId === 'string' ? raw.rootId : raw.messageId,
    // The message this task replies to, when it is a quoted reply. Needed to
    // locate an attachment that lives on the quoted message.
    parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
    chatId: typeof raw.chatId === 'string' ? raw.chatId : '',
    senderId: typeof raw.senderId === 'string' ? raw.senderId : '',
    text: typeof raw.text === 'string' ? raw.text : '',
    createTime: typeof raw.createTime === 'string' ? raw.createTime : '0',
    // The attachment the author sent with this message, when there was one.
    // Stored so the task stays reachable after a restart, not just while the
    // event is in memory.
    imageKey: typeof raw.imageKey === 'string' ? raw.imageKey : null,
    fileKey: typeof raw.fileKey === 'string' ? raw.fileKey : null,
    fileName: typeof raw.fileName === 'string' ? raw.fileName : null,
    // How the attachment was found: `own` when the message carried it, `quoted`
    // when it came from the message this task replies to.
    attachmentFrom: raw.attachmentFrom === 'quoted' ? 'quoted' : (raw.attachmentFrom === 'own' ? 'own' : null),
    // The message the attachment actually belongs to. A quoted attachment lives
    // on the parent, and Feishu rejects a download whose id and key disagree.
    attachmentMessageId: typeof raw.attachmentMessageId === 'string' ? raw.attachmentMessageId : null,
    // Why a quoted attachment could not be read, when that happened.
    quotedAttachmentError: typeof raw.quotedAttachmentError === 'string' ? raw.quotedAttachmentError : null,
    status: raw.status,
    receivedAt: typeof raw.receivedAt === 'string' ? raw.receivedAt : new Date().toISOString(),
    // Each outbound message keeps its own deduplication id so a retry re-sends
    // the identical request instead of creating a second message.
    replies: Array.isArray(raw.replies)
      ? raw.replies
        .filter(reply => typeof reply === 'object' && reply !== null
          && typeof reply.uuid === 'string' && typeof reply.text === 'string')
        .map(reply => ({
          uuid: reply.uuid,
          text: reply.text,
          stage: typeof reply.stage === 'string' ? reply.stage : 'reply',
          at: typeof reply.at === 'string' ? reply.at : new Date().toISOString(),
          messageId: typeof reply.messageId === 'string' ? reply.messageId : null,
        }))
      : [],
    acknowledgement: decodeAcknowledgement(raw.acknowledgement),
    deliveryError: typeof raw.deliveryError === 'string' ? raw.deliveryError : null,
    messageHandle: typeof raw.messageHandle === 'string' ? raw.messageHandle : null,
  }
}

/** Validate the optional acknowledgement receipt on a task record. */
function decodeAcknowledgement(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  if (typeof raw.uuid !== 'string' || raw.uuid === '') return null
  return {
    uuid: raw.uuid,
    at: typeof raw.at === 'string' ? raw.at : new Date().toISOString(),
    messageId: typeof raw.messageId === 'string' ? raw.messageId : null,
  }
}

/**
 * Per-session Feishu storage.
 *
 * One instance owns one session's binding and task files. Instances are cheap
 * and hold no open handles, so a controller can keep one per active binding.
 */
export class BindingStore {
  #root
  #sessionId

  /**
   * @param {string} dataDir - plugin data root.
   * @param {string} sessionId - owning session id.
   */
  constructor(dataDir, sessionId) {
    this.#root = join(dataDir, 'bindings', assertSessionId(sessionId))
    this.#sessionId = sessionId
  }

  /** The directory holding this binding's files. */
  get directory() {
    return this.#root
  }

  /** The owning session id. */
  get sessionId() {
    return this.#sessionId
  }

  #path(name) {
    return join(this.#root, name)
  }

  /** Create the directory with owner-only permissions. */
  async ensure() {
    await mkdir(this.#root, { recursive: true, mode: 0o700 })
  }

  /**
   * Read the binding document.
   * @returns {Promise<object|null>} the binding, or null when none exists.
   */
  async readBinding() {
    const { found, value } = await readJson(this.#path('binding.json'))
    if (!found) return null
    const binding = decodeBinding(value)
    if (binding === null) throw new Error('Feishu binding file is malformed: binding.json')
    return binding
  }

  /**
   * Persist the binding document.
   * @param {object} binding - validated binding facts.
   */
  async writeBinding(binding) {
    await this.ensure()
    await writeJsonAtomic(this.#path('binding.json'), binding)
  }

  /**
   * Read every task record for this binding.
   * @returns {Promise<object[]>} task records, oldest first.
   */
  async readJobs() {
    const { found, value } = await readJson(this.#path('jobs.json'))
    if (!found) return []
    if (!Array.isArray(value)) throw new Error('Feishu task file is malformed: jobs.json')
    return value.map(decodeJob).filter(job => job !== null)
  }

  /**
   * Persist task records, trimming the oldest settled ones past the cap.
   * @param {object[]} jobs - task records.
   */
  async writeJobs(jobs) {
    await this.ensure()
    const trimmed = jobs.length <= MAX_JOBS ? jobs : trimJobs(jobs)
    await writeJsonAtomic(this.#path('jobs.json'), trimmed)
  }

  /**
   * Read the desired listener state.
   * @returns {Promise<{enabled: boolean}>} desired state.
   */
  async readListenerState() {
    const { found, value } = await readJson(this.#path('listener.json'))
    if (!found || typeof value !== 'object' || value === null) return { enabled: false }
    return { enabled: value.enabled === true }
  }

  /**
   * Persist the desired listener state so it survives a Host restart.
   * @param {boolean} enabled - whether the listener should run.
   */
  async writeListenerState(enabled) {
    await this.ensure()
    await writeJsonAtomic(this.#path('listener.json'), { enabled })
  }

  /** Remove every file for this binding. */
  async remove() {
    await rm(this.#root, { recursive: true, force: true })
  }
}

/**
 * Keep the newest tasks, preferring to drop already-settled ones.
 * @param {object[]} jobs - all task records.
 * @returns {object[]} the retained records.
 */
function trimJobs(jobs) {
  const settled = new Set([JOB_STATUS.replied, JOB_STATUS.acknowledged])
  const kept = []
  let budget = MAX_JOBS
  // Walk newest-first so the most recent work always survives.
  for (let index = jobs.length - 1; index >= 0 && budget > 0; index -= 1) {
    const job = jobs[index]
    if (settled.has(job.status) && budget <= Math.floor(MAX_JOBS / 4)) continue
    kept.push(job)
    budget -= 1
  }
  return kept.reverse()
}

/**
 * List every session id that has a binding directory.
 * @param {string} dataDir - plugin data root.
 * @returns {Promise<string[]>} session ids.
 */
export async function listBoundSessions(dataDir) {
  const { readdir } = await import('node:fs/promises')
  try {
    const entries = await readdir(join(dataDir, 'bindings'), { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory() && SESSION_ID.test(entry.name)).map(entry => entry.name)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/**
 * Create a fresh task identity.
 * @returns {string} a UUID safe for filenames and tool arguments.
 */
export function newJobId() {
  return randomUUID()
}
