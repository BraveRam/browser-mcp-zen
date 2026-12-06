let eventSink = null;

export function setZenMcpEventSink(fn) {
  eventSink = typeof fn === 'function' ? fn : null;
}

export class ZenMcpInputParent extends JSWindowActorParent {
  receiveMessage(message) {
    if (!eventSink) return;
    eventSink(message.name, message.data, this.browsingContext);
  }
}
