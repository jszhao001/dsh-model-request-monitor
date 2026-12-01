import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { openRequestStore } from './store.js'

// SQLite scans and writes run on a dedicated thread so monitoring cannot block
// the Host's model stream event loop. The worker queue also orders reads/writes.
export async function openAsyncRequestStore(directory) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { directory } })
  const ready = Promise.withResolvers()
  const pending = new Map()
  let sequence = 0
  let failure
  let closing = false
  const fail = error => {
    failure = error
    ready.reject(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  worker.on('error', fail)
  worker.on('exit', code => {
    if (!closing || code !== 0 || pending.size) fail(new Error(`Request store worker exited (${code})`))
  })
  worker.on('message', message => {
    if (message.ready) { ready.resolve(); return }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error))
    else request.resolve(message.value)
  })
  function invoke(method, ...args) {
    if (failure) return Promise.reject(failure)
    if (closing) return Promise.reject(new Error('Request store is closed'))
    const id = ++sequence
    const request = Promise.withResolvers()
    pending.set(id, request)
    try { worker.postMessage({ id, method, args }) } catch (error) {
      pending.delete(id)
      request.reject(error)
    }
    return request.promise
  }
  try { await ready.promise } catch (error) {
    await worker.terminate()
    throw error
  }
  return {
    record: row => invoke('record', row),
    list: range => invoke('list', range),
    detail: id => invoke('detail', id),
    purge: options => invoke('purge', options),
    async close() {
      if (closing) return
      const closed = invoke('close')
      closing = true
      try { await closed } finally { await worker.terminate() }
    },
  }
}

if (!isMainThread && workerData?.directory) {
  const store = openRequestStore(workerData.directory)
  parentPort.on('message', ({ id, method, args }) => {
    try {
      const value = store[method](...args)
      parentPort.postMessage({ id, value })
    } catch (error) {
      parentPort.postMessage({ id, error: error.message })
    }
  })
  parentPort.postMessage({ ready: true })
}
