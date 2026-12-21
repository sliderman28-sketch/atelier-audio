// Capture du micro : renvoie les échantillons bruts au fil principal.
class RecorderProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length) this.port.postMessage(input.map((ch) => ch.slice(0)));
    return true;
  }
}
registerProcessor('atelier-recorder', RecorderProcessor);
