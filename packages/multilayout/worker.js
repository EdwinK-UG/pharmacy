importScripts('pyodide.js');
const sessions = new Map();
let ort;
self.infer = async (model, tensor, shape) => {
  const view = tensor.getBuffer('f32');
  let input;
  try {
    input = new ort.Tensor('float32', view.data.slice(), JSON.parse(shape));
  } finally {
    view.release();
  }
  if (!sessions.has(model)) {
    const resp = await fetch('models/' + model + '.onnx');
    if (!resp.ok) throw Error('model unavailable');
    sessions.set(
      model,
      await ort.InferenceSession.create(await resp.arrayBuffer(), { executionProviders: ['wasm'] }),
    );
  }
  const session = sessions.get(model);
  const output = await session.run({ [session.inputNames[0]]: input });
  const t = output[session.outputNames[0]];
  return { data: t.data, dims: t.dims };
};
onmessage = async ({ data }) => {
  try {
    ort = await import('/ort/ort.wasm.min.mjs');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = location.origin + '/ort/';
    const py = await loadPyodide();
    await py.loadPackage('opencv-python');
    py.FS.mkdir('models');
    await Promise.all(
      [
        'engine.py',
        'reader.py',
        'grid.py',
        'readgrid.py',
        'refine.py',
        'simple.py',
        'voting.py',
        'headings.py',
        'models/tiny.json',
        'models/en.json',
        'models/lot.npz',
      ].map(async (f) => {
        const r = await fetch(f);
        if (!r.ok) throw Error('asset missing');
        py.FS.writeFile(f, new Uint8Array(await r.arrayBuffer()));
      }),
    );
    py.FS.writeFile('page.jpg', new Uint8Array(await data.arrayBuffer()));
    const rows = await py.runPythonAsync("from reader import analyze\nanalyze('page.jpg')");
    postMessage(JSON.parse(rows));
  } catch {
    postMessage(null);
  }
};
