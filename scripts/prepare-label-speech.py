"""Install the offline label voice assets into the web build. Python 3 standard library."""
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
import gzip, io, tarfile, zipfile, time

dest = Path(__file__).resolve().parents[1] / 'apps/web/public/label-speech/en015-b2'
dest.mkdir(exist_ok=True, parents=True)
cache = Path(__file__).resolve().parents[1] / "node_modules/.cache/label-reader"
cache.mkdir(parents=True,exist_ok=True)

# A build calls this again, sometimes twice. The same script leaves the same files, so a finished
# install is kept: fetching and compressing the model is most of the time of a web build.
stamp = cache / 'installed.txt'
wanted = sha256(Path(__file__).read_bytes()).hexdigest()
files = ['vosk.js', 'vosk-worker.js', 'english.tar.gz.0', 'english.tar.gz.1',
    'NOTICE.txt', 'LICENSE.txt', 'uuid-license.txt', 'uuid-credits.txt']
if stamp.exists() and stamp.read_text() == wanted and all((dest / f).exists() for f in files):
    print('Voice assets are already in', dest)
    raise SystemExit
stamp.unlink(missing_ok=True)


def download(name,url,digest):
    """Reuse only verified files, including on an offline rebuild."""
    path = cache / name
    if path.exists():
        data = path.read_bytes()
        if sha256(data).hexdigest()==digest:
            return data
    for attempt in range(3):
        try:
            with urlopen(url, timeout=100) as response:
                data = response.read()
            if sha256(data).hexdigest() != digest:
                raise ValueError(f"Unexpected digest for {name}")
            path.write_bytes(data)
            return data
        except (OSError,ValueError):
            if attempt==2:
                raise
            time.sleep(2**attempt)


# The pinned Emscripten bundle emits three JS string compilers. Use ordinary
# closures for its embind calls. Keep the till's existing CSP on every route.
def adapt_runtime(js):
    from base64 import b64decode
    prefix, data = js.split(b"createBase64WorkerFactory('")
    encoded, suffix = data.split(b"'", 1)
    worker = b64decode(encoded).decode('utf-8')

    def replace_body(start, end, replacement):
        nonlocal worker
        a = worker.index(start)
        b = worker.index(end, a)
        worker = worker[:a] + replacement + worker[b:]

    replace_body("return new Function(", "var emval_free_list", """
        return function() { 'use strict'; return body.apply(this, arguments); }
    }""")
    replace_body('var argsList="";var argsListWired=', 'function heap32VectorToArray', """
        return function(...values) {
            if (values.length !== argCount-2) throwBindingError('Wrong number of arguments for '+humanName);
            const destructors=needsDestructorStack?[]:null;
            const start=isClassMethodFunc?1:2;
            const wired=[];
            for(let i=start;i<argCount;i++)
                wired.push(argTypes[i].toWireType(destructors,i===1?this:values[i-2]));
            const result=cppInvokerFunc(cppTargetFunc,...wired);
            if(destructors)runDestructors(destructors);
            else for(let i=start;i<argCount;i++) {
                const destroy=argTypes[i].destructorFunction;
                if(destroy)destroy(wired[i-start]);
            }
            if(returns)return argTypes[0].fromWireType(result);
        };
    }""")
    replace_body('var signatureName=retType.name+', 'function __emval_incref', """
        return __emval_addMethodCaller(function(handle,name,destructors,ptr) {
            const values=[];
            for(const type of types.slice(1)) {
                values.push(type.readValueFromPointer(ptr));
                ptr+=type.argPackAdvance;
            }
            const result=handle[name](...values);
            types.slice(1).forEach((type,i)=>type.deleteObject?.(values[i]));
            if(!retType.isVoid)return retType.toWireType(destructors,result);
        });
    }""")
    # Cache only the application assets via the service worker. IDBFS fails
    # in restricted storage contexts and duplicates 70+ MB of extracted files.
    worker = worker.replace("this.Vosk.FS.mount(this.Vosk.IDBFS, {}, storagePath);", "")
    # Stream two parts sequentially to the same virtual file (25 MiB host limit).
    replace_body("let response=yield fetch(url);", "function extract(archivePath", """
        FS.mkdirTree(path.substring(0,path.lastIndexOf("/")));
        const file=FS.open(path,"w");
        try {
            for(const part of [0,1]) {
                const response=yield fetch(url+"."+part);
                if(!response.ok)throw new Error("Missing speech assets");
                yield writeStreamToFile(response.body.getReader(),file,Number(response.headers.get("Content-Length")));
            }
        }finally{FS.close(file);}
    })}""")
    if 'new_(Function,' in worker or 'new Function(' in worker:
        raise ValueError('Unexpected Emscripten build')
    # Serve a separate, inspectable worker from this runtime's versioned folder.
    # This avoids keeping an additional multi-megabyte base64 wrapper in the page.
    (dest / 'vosk-worker.js').write_bytes(worker.encode('utf-8'))
    js = prefix[:prefix.index(b'function decodeBase64(')] + b"""
    const workerUrl = new URL('vosk-worker.js', document.currentScript.src);
    function WorkerFactory(options) { return new Worker(workerUrl, options); }
    """ + suffix[suffix.index(b'var ClientMessage;'):]
    # Preserve the upstream uuid implementation credits in the shipped notices.
    credits=[]
    for marker, end_marker in [(b'/*\n     * Browser-compatible JavaScript MD5',b'function md5('),
                              (b"// Adapted from Chris Veness",b'function f(s,')]:
        start = js.index(marker)
        end = js.index(end_marker,start)
        credits.append(js[start:end])
        js=js[:start]+b'/* See uuid-credits.txt */\n'+js[end:]
    (dest/'uuid-credits.txt').write_bytes(b'\n'.join(credits))
    start = js.index(b'this.postMessage({', js.index(b'terminate() {'))
    end = js.index(b'this._ready = false;', start)
    return js[:start] + b'this.worker.terminate();' + js[end:]


def install(js, archive):
    (dest/'vosk.js').write_bytes(adapt_runtime(js))
    middle = len(archive)//2
    for part, data in enumerate([archive[:middle],archive[middle:]]):
        (dest/('english.tar.gz.'+str(part))).write_bytes(data)

runtime=download("runtime.tgz", "https://registry.npmjs.org/vosk-browser/-/vosk-browser-0.0.8.tgz",
    "fd16fc7e64c935d7a79cf07c8f67d84232b6485376a59144af8a234979a9a4b4")
with tarfile.open(fileobj=io.BytesIO(runtime)) as src:
    js = src.extractfile("package/dist/vosk.js").read()
model = download("model.zip", "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
    "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498")
buf=io.BytesIO()
with zipfile.ZipFile(io.BytesIO(model)) as archive, tarfile.open(fileobj=buf,mode='w') as out:
    for name in archive.namelist():
        entry = tarfile.TarInfo(name)
        if name.endswith('/'):
            entry.type=tarfile.DIRTYPE
            entry.mode=0o755
            out.addfile(entry)
            continue
        data = archive.read(name)
        entry.size = len(data)
        out.addfile(entry,io.BytesIO(data))
install(js,gzip.compress(buf.getvalue(),mtime=0))
(dest/'NOTICE.txt').write_text('Vosk Browser 0.0.8 by Ciaran O’Reilly, Vosk and Kaldi (Apache 2.0). Vosk small en-US 0.15 © 2020 Alpha Cephei Inc, repackaged in two parts. DawaTill adapts the runtime for CSP, local caching and worker disposal.\nhttps://github.com/ccoreilly/vosk-browser\nhttps://alphacephei.com/vosk/models\n',encoding='utf-8')
(dest/'LICENSE.txt').write_bytes(download('apache.txt','https://www.apache.org/licenses/LICENSE-2.0.txt','cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'))
with tarfile.open(fileobj=io.BytesIO(download('uuid.tgz','https://registry.npmjs.org/uuid/-/uuid-9.0.0.tgz','567f987accbdaf335dc77e9d387b296965dae6831e941b6bb29c0ba29c47634f'))) as src:
    (dest/'uuid-license.txt').write_bytes(src.extractfile('package/LICENSE.md').read())
stamp.write_text(wanted)
print('Installed voice assets in',dest)
