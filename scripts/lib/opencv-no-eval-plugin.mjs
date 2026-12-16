import { createHash } from 'node:crypto';

/**
 * OpenCV.js without string evaluation, for the app and for the reader gate's harness.
 *
 * The page's Content-Security-Policy (`apps/web/public/_headers`, and the desktop app's in
 * `tauri.conf.json`) allows `'wasm-unsafe-eval'` but not `'unsafe-eval'`. The prebuilt OpenCV.js
 * that PaddleOCR uses (`@techstark/opencv-js`) was compiled by an older Emscripten whose embind
 * glue builds functions from strings (`new Function(...)`) while OpenCV starts up, so under that policy the
 * on-device photo reader stopped with "Evaluating a string as JavaScript violates the following
 * Content Security Policy directive".
 *
 * This plugin rewrites the four glue functions that do so (named functions, calls into the WASM
 * function table, the invoker behind every OpenCV function and method, and JavaScript method calls
 * from C++) into plain closures, as Emscripten itself writes them for builds without string
 * evaluation, so the policy can stay as it is. It also
 * skips a `fetch()` of OpenCV's own `data:` URL (its WASM is embedded in the script): the policy's
 * `connect-src` refuses that fetch, which only worked because Emscripten then decoded the URL
 * itself, and every till logged a policy violation for it.
 *
 * Each rewrite must match exactly once: an OpenCV upgrade that changes the glue fails the build here
 * instead of shipping a reader that the policy stops (scripts/opencv-no-eval.test.mjs runs the
 * rewritten library with string evaluation switched off).
 */

/** OpenCV.js as published: `@techstark/opencv-js/dist/opencv.js`. */
const OPENCV_FILE = /[\\/]@techstark[\\/]opencv-js[\\/]dist[\\/]opencv\.js$/;

/**
 * Whole functions of OpenCV.js's glue, each found by where it starts and where the next one starts,
 * and pinned by the SHA-256 of its published text: a library whose glue differs in any way fails the
 * build instead of getting a rewrite written for other code.
 *
 * The replacements follow Emscripten's own code for builds without string evaluation
 * (`-sDYNAMIC_EXECUTION=0`): the same calls in the same order, each method called on the same
 * object, the same argument-count check and the same destructors.
 *
 * @type {ReadonlyArray<{ what: string, start: string, next: string, sha256: string, replace: string }>}
 */
const REWRITES = [
  {
    what: 'embind createNamedFunction (named classes and errors)',
    start: 'function createNamedFunction(',
    next: 'function extendError(',
    sha256: 'a95503dfa8465a8517c1b5d99e003f0b381cc7055e723205c0c7bd250cb99a6c',
    replace: `function createNamedFunction(name,body){name=makeLegalFunctionName(name);
var namedFunction=function(){"use strict";return body.apply(this,arguments)};
try{Object.defineProperty(namedFunction,"name",{value:name})}catch(e){}
return namedFunction}`,
  },
  {
    what: 'embind makeDynCaller (calls into the WASM function table)',
    start: 'function embind__requireFunction(',
    next: 'var UnboundTypeError=',
    sha256: '9adf99c4da8a0147c93299a059d56e930805198b430453b1362009760ac95766',
    replace: `function embind__requireFunction(signature,rawFunction){signature=readLatin1String(signature);
function makeDynCaller(dynCall){var argCount=signature.length-1;
return function(){var callArgs=[rawFunction];for(var j=0;j<argCount;++j){callArgs.push(arguments[j])}
return dynCall.apply(null,callArgs)}}
var fp;if(Module["FUNCTION_TABLE_"+signature]!==undefined){fp=Module["FUNCTION_TABLE_"+signature][rawFunction]}
else if(typeof FUNCTION_TABLE!=="undefined"){fp=FUNCTION_TABLE[rawFunction]}
else{var dc=Module["dynCall_"+signature];if(dc===undefined){dc=Module["dynCall_"+signature.replace(/f/g,"d")];
if(dc===undefined){throwBindingError("No dynCall invoker for signature: "+signature)}}fp=makeDynCaller(dc)}
if(typeof fp!=="function"){throwBindingError("unknown function pointer with signature "+signature+": "+rawFunction)}
return fp}`,
  },
  {
    what: 'embind craftInvokerFunction (every OpenCV function and method)',
    start: 'function craftInvokerFunction(',
    next: 'function heap32VectorToArray(',
    sha256: 'c3b5cdb7cca16a1c5e64153b4c4a1fe191754afcb67e3821dbeb82992761732f',
    replace: `function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){
var argCount=argTypes.length;
if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and 'this' types!")}
var isClassMethodFunc=argTypes[1]!==null&&classType!==null;
var needsDestructorStack=false;
for(var i=1;i<argTypes.length;++i){if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}}
var returns=argTypes[0].name!=="void";
var expectedArgCount=argCount-2;
var retType=argTypes[0];var classParam=argTypes[1];
var invokerFunction=function(){
if(arguments.length!==expectedArgCount){throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+expectedArgCount+" args!")}
var destructors=needsDestructorStack?[]:null;
var thisWired;var argsWired=new Array(expectedArgCount);var invokerArgs=[cppTargetFunc];
if(isClassMethodFunc){thisWired=classParam.toWireType(destructors,this);invokerArgs.push(thisWired)}
for(var i=0;i<expectedArgCount;++i){argsWired[i]=argTypes[i+2].toWireType(destructors,arguments[i]);invokerArgs.push(argsWired[i])}
var rv=cppInvokerFunc.apply(null,invokerArgs);
if(needsDestructorStack){runDestructors(destructors)}
else{for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){var dtor=argTypes[i].destructorFunction;
if(dtor!==null){dtor(i===1?thisWired:argsWired[i-2])}}}
if(returns){return retType.fromWireType(rv)}};
try{Object.defineProperty(invokerFunction,"name",{value:makeLegalFunctionName(humanName)})}catch(e){}
return invokerFunction}`,
  },
  {
    what: 'emval method callers (JavaScript methods called from OpenCV)',
    start: 'function __emval_get_method_caller(',
    next: 'function __emval_get_property(',
    sha256: '6a0b52f7d9ed4b996f561ebd6f30cef212dc48b3f652e38e2e432224855a85c6',
    replace: `function __emval_get_method_caller(argCount,argTypes){var types=__emval_lookupTypes(argCount,argTypes);
var retType=types[0];var callArgCount=argCount-1;
var invokerFunction=function(handle,name,destructors,args){var offset=0;var callArgs=new Array(callArgCount);
for(var i=0;i<callArgCount;++i){callArgs[i]=types[i+1].readValueFromPointer(args+offset);offset+=types[i+1]["argPackAdvance"]}
var rv=handle[name].apply(handle,callArgs);
for(var i=0;i<callArgCount;++i){if(types[i+1]["deleteObject"]){types[i+1].deleteObject(callArgs[i])}}
if(!retType.isVoid){return retType.toWireType(destructors,rv)}};
return __emval_addMethodCaller(invokerFunction)}`,
  },
  {
    // OpenCV's WASM is embedded in the script as a data: URL. The published glue fetch()es it, the
    // policy's connect-src refuses that, and only then does the glue decode the URL itself: it works,
    // but every till logs a policy violation. Decode it straight away.
    what: 'wasm fetch of the embedded data: URL',
    start: 'function getBinaryPromise(',
    next: 'function createWasm(',
    sha256: '311284f851ff9c6a3aa3d480320cd2306260cfadfdbfd6e150e28cecfc80bad9',
    replace: `function getBinaryPromise(){if(!wasmBinary&&(ENVIRONMENT_IS_WEB||ENVIRONMENT_IS_WORKER)&&typeof fetch==="function"&&!isDataURI(wasmBinaryFile)){
return fetch(wasmBinaryFile,{credentials:"same-origin"}).then(function(response){if(!response["ok"]){throw"failed to load wasm binary file at '"+wasmBinaryFile+"'"}return response["arrayBuffer"]()}).catch(function(){return getBinary()})}
return new Promise(function(resolve,reject){resolve(getBinary())})}`,
  },
];

/** Code built from a string, in any of the forms the glue uses. */
const STRING_EVALUATION = /\bnew Function\s*\(|\bnew_\(\s*Function\b|(?<![\w$.])eval\s*\(/;

/**
 * Rewrites OpenCV.js's source; throws when a rewrite does not match exactly once.
 *
 * @param {string} code the source of `opencv.js`
 * @returns {string}
 */
export function patchOpencvSource(code) {
  let out = code;
  for (const { what, start, next, sha256, replace } of REWRITES) {
    const at = out.indexOf(start);
    const end = at === -1 ? -1 : out.indexOf(next, at);
    const unique = at !== -1 && out.indexOf(start, at + start.length) === -1;
    if (!unique || end === -1 || hash(out.slice(at, end)) !== sha256) {
      throw new Error(
        `OpenCV.js no longer matches the expected glue (${what}): check that the photo reader still ` +
          'starts without string evaluation, then update scripts/lib/opencv-no-eval-plugin.mjs',
      );
    }
    out = out.slice(0, at) + replace + out.slice(end);
  }
  if (STRING_EVALUATION.test(out)) {
    throw new Error('OpenCV.js still builds code from a string after the rewrite');
  }
  return out;
}

/** @param {string} text */
function hash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * @param {string} name the plugin's name (for Vite's messages)
 * @returns {import('vite').Plugin}
 */
export function opencvNoEvalPlugin(name = 'dawa-opencv-no-eval') {
  return {
    name,
    enforce: 'pre',
    transform(code, id) {
      // Only the file itself: Vite's CommonJS wrappers reach this hook as the same path with a
      // query (for example ?commonjs-es-import) and hold no OpenCV code.
      if (id.includes('?') || !OPENCV_FILE.test(id)) return null;
      try {
        return { code: patchOpencvSource(code), map: null };
      } catch (err) {
        this.error(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
