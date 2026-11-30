import { EventEmitter } from 'node:events';

// In-process bus feeding the dashboard stream. Payloads carry no visitor names or phones.
export function createEventBus() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  return {
    publish(type, data) {
      emitter.emit('event', { type, data });
    },
    subscribe(listener) {
      emitter.on('event', listener);
      return () => emitter.off('event', listener);
    },
    listenerCount() {
      return emitter.listenerCount('event');
    },
  };
}
