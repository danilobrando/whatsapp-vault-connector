import crypto from 'node:crypto'

export function createHumanSender({ random = Math.random, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, audit = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, readTimeoutMs = 5000, presenceTimeoutMs = 5000, sendTimeoutMs = 60000 } = {}) {
  const pending = new Map()
  let queue = Promise.resolve()
  let lastSendAt = 0
  let unavailableTimer = null
  let currentSocket = null
  let socketEpoch = 0
  const socketWaiters = new Set()

  function cancelUnavailable() {
    if (unavailableTimer) clearTimer(unavailableTimer)
    unavailableTimer = null
  }
  function changeSocket(sock) {
    if (currentSocket === sock) return
    currentSocket = sock
    socketEpoch++
    for (const wake of socketWaiters) wake()
    socketWaiters.clear()
    cancelUnavailable()
  }
  function socketClosed(sock) { if (currentSocket === sock) changeSocket(null) }
  function socketChanged(sock) { changeSocket(sock) }
  function assertCurrent(sock, epoch) {
    if (currentSocket !== sock || socketEpoch !== epoch) {
      const error = new Error('WhatsApp socket changed while send was queued')
      error.cause = 'socket_changed'
      throw error
    }
  }
  function add(message) {
    const key = message?.key || {}, jid = key.remoteJid
    if (!jid || key.fromMe || jid === 'status@broadcast' || message.messageStubType === 2 || !key.id) return
    let list = pending.get(jid)
    if (!list) pending.set(jid, list = [])
    list.push({ id: key.id, remoteJid: jid, ...(key.participant ? { participant: key.participant } : {}) })
    if (list.length > 200) list.splice(0, list.length - 200)
  }
  function clear(jid) { pending.delete(jid) }
  function clearOwnRead(jid, messageIds) {
    if (!jid) return
    if (messageIds == null || (Array.isArray(messageIds) && messageIds.length === 0)) { clear(jid); return }
    const ids = new Set((Array.isArray(messageIds) ? messageIds : [messageIds]).filter(id => typeof id === 'string'))
    const list = pending.get(jid)
    if (!list) return
    const remaining = list.filter(message => !ids.has(message.id))
    if (remaining.length) pending.set(jid, remaining)
    else pending.delete(jid)
  }
  const delay = (min, max) => Math.floor(min + random() * (max - min + 1))

  function socketOperation(sock, epoch, operation, timeoutMs, timeoutCause, soft = false) {
    let timer
    let wakeSocket
    const changed = new Promise((_, reject) => {
      wakeSocket = () => {
        const error = new Error('WhatsApp socket changed while send was in progress')
        error.cause = 'socket_changed'
        reject(error)
      }
      socketWaiters.add(wakeSocket)
    })
    const timed = new Promise((_, reject) => {
      timer = setTimer(() => {
        const error = new Error(timeoutCause === 'send_timeout' ? 'WhatsApp send timed out' : 'WhatsApp socket operation timed out')
        error.cause = timeoutCause
        reject(error)
      }, timeoutMs)
      timer?.unref?.()
    })
    const work = Promise.resolve().then(() => { assertCurrent(sock, epoch); return operation() })
    return Promise.race([work, changed, timed]).catch(error => {
      if (soft && error?.cause !== 'socket_changed') return { timedOut: error?.cause === timeoutCause, failed: true }
      throw error
    }).finally(() => {
      clearTimer(timer)
      socketWaiters.delete(wakeSocket)
    })
  }

  function send(sock, jid, content, { human = true, readBeforeReply = true, document = false } = {}) {
    // Direct callers (including unit tests) may not have registered lifecycle
    // callbacks. The daemon registers its current socket before any sends.
    if (currentSocket === null) currentSocket = sock
    const epoch = socketEpoch
    const run = async () => {
      assertCurrent(sock, epoch)
      if (human && lastSendAt) {
        const gap = delay(8000, 28000), remaining = lastSendAt + gap - now()
        if (remaining > 0) await sleep(remaining)
        assertCurrent(sock, epoch)
      }
      if (readBeforeReply) {
        const messages = [...(pending.get(jid) || [])]
        if (messages.length) {
          await sleep(delay(1500, 6000))
          assertCurrent(sock, epoch)
          let result = 'ok'
          try {
            const outcome = await socketOperation(sock, epoch, () => sock.readMessages(messages), readTimeoutMs, 'read_timeout', true)
            if (outcome?.timedOut) result = 'timeout'
            else if (outcome?.failed) result = 'error'
          } catch (error) { result = error?.cause === 'socket_changed' ? 'socket_changed' : 'error' }
          if (result !== 'socket_changed') {
            const ids = new Set(messages.map(message => message.id))
            const current = pending.get(jid) || []
            const remaining = current.filter(message => !ids.has(message.id))
            if (remaining.length) pending.set(jid, remaining)
            else pending.delete(jid)
          }
          audit('read.marked', { count: messages.length, chatType: jid.endsWith('@g.us') ? 'group' : 'individual', chatHash: crypto.createHash('sha256').update(jid).digest('hex').slice(0, 12), result })
        }
      }
      if (human) {
        for (const [name, args] of [['sendPresenceUpdate', ['available']], ['presenceSubscribe', [jid]], ['sendPresenceUpdate', ['composing', jid]]]) {
          assertCurrent(sock, epoch)
          try { await socketOperation(sock, epoch, () => sock[name]?.(...args), presenceTimeoutMs, 'presence_timeout', true) } catch (error) { if (error?.cause === 'socket_changed') throw error }
        }
        await sleep(Math.min(document ? delay(2000, 5000) : Math.floor(String(content?.text || '').length * delay(30, 80)), 8000))
        assertCurrent(sock, epoch)
        try { await socketOperation(sock, epoch, () => sock.sendPresenceUpdate?.('paused', jid), presenceTimeoutMs, 'presence_timeout', true) } catch (error) { if (error?.cause === 'socket_changed') throw error }
      }
      assertCurrent(sock, epoch)
      let sendStarted = false
      let result
      try {
        result = await socketOperation(sock, epoch, () => { sendStarted = true; return sock.sendMessage(jid, content) }, sendTimeoutMs, 'send_timeout')
      } catch (error) {
        if (sendStarted && (error?.cause === 'socket_changed' || error?.cause === 'send_timeout')) {
          error.detailCause = error.cause
          error.cause = 'send_unconfirmed'
        }
        throw error
      }
      lastSendAt = now()
      if (human) {
        cancelUnavailable()
        unavailableTimer = setTimer(() => {
          unavailableTimer = null
          if (currentSocket !== sock || socketEpoch !== epoch) return
          try { Promise.resolve(socketOperation(sock, epoch, () => sock.sendPresenceUpdate?.('unavailable'), presenceTimeoutMs, 'presence_timeout', true)).catch(() => {}) } catch {}
        }, delay(10000, 60000))
        unavailableTimer?.unref?.()
      }
      return result
    }
    const result = queue.then(run, run)
    queue = result.catch(() => {})
    return result
  }
  return { add, clear, clearOwnRead, send, pending, idle: () => queue, socketClosed, socketChanged }
}
