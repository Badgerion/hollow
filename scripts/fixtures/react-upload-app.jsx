/**
 * Real React upload fixture app (mechanism 4 proof).
 *
 * Bundled at test time by scripts/test-react-upload.ts with esbuild
 * from the installed react, react-dom and react-dropzone packages:
 * a genuine production bundle with React's synthetic event system,
 * root delegation, controlled-component value tracking and
 * react-dropzone's drag/drop + file-selector handling. Not a
 * hand-written imitation.
 *
 * Two upload surfaces, the shapes modern SaaS apps ship:
 *  1. react-dropzone zone: click opens the hidden input, drop reads
 *     dataTransfer through file-selector, onDrop receives
 *     acceptedFiles and uploads immediately.
 *  2. Plain React file input: onChange reads e.target.files, stores
 *     the pick in state, resets e.target.value (the common pattern
 *     so re-picking the same file fires change again), uploads.
 *
 * State is rendered as text markers so hollow's map can assert what
 * React actually saw: name, size, type, drag-active transitions.
 */
import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useDropzone } from 'react-dropzone';

const UPLOAD_BASE = window.__UPLOAD_BASE__ || '';

async function uploadFiles(path, files) {
  const fd = new FormData();
  for (const file of files) fd.append('file', file);
  const r = await fetch(UPLOAD_BASE + path, { method: 'POST', body: fd });
  return r.status;
}

function describe(files) {
  return files.map(f => `${f.name}:${f.size}:${f.type}`).join(',');
}

function Dropzone() {
  const [accepted, setAccepted] = useState('none');
  const [rejected, setRejected] = useState('none');
  const [status, setStatus] = useState('idle');
  const onDrop = useCallback(async (acceptedFiles, fileRejections) => {
    setAccepted(acceptedFiles.length ? describe(acceptedFiles) : 'empty');
    setRejected(fileRejections.length
      ? fileRejections.map(r => r.file.name).join(',')
      : 'none');
    if (acceptedFiles.length) {
      const code = await uploadFiles('/upload-dropzone', acceptedFiles);
      setStatus('uploaded ' + code);
    }
  }, []);
  const { getRootProps, getInputProps, isDragActive } = useDropzone({ onDrop });
  return (
    <section>
      <div {...getRootProps()} id="zone">
        <input {...getInputProps()} id="dz-input" />
        <p>Drop files here or click to browse</p>
        <p id="dz-drag">{isDragActive ? 'drag:active' : 'drag:idle'}</p>
      </div>
      <p id="dz-accepted">accepted:{accepted}</p>
      <p id="dz-rejected">rejected:{rejected}</p>
      <p id="dz-status">dz-status:{status}</p>
    </section>
  );
}

function PlainReactInput() {
  const [picked, setPicked] = useState('none');
  const [status, setStatus] = useState('idle');
  const [changes, setChanges] = useState(0);
  async function onChange(e) {
    const files = Array.from(e.target.files || []);
    setChanges(c => c + 1);
    setPicked(files.length ? describe(files) : 'empty');
    // Common React pattern: clear the input so picking the same
    // file again still fires change. Controlled value tracking
    // must not swallow the next hollow attach.
    e.target.value = '';
    if (files.length) {
      const code = await uploadFiles('/upload-react-input', files);
      setStatus('uploaded ' + code);
    }
  }
  return (
    <div>
      <label>
        Attach document
        <input type="file" id="plain-input" multiple onChange={onChange} />
      </label>
      <p id="plain-picked">picked:{picked}</p>
      <p id="plain-changes">changes:{changes}</p>
      <p id="plain-status">plain-status:{status}</p>
    </div>
  );
}

function App() {
  return (
    <main>
      <h1>React upload fixture</h1>
      <p id="react-ready">react-ready:{React.version}</p>
      <Dropzone />
      <PlainReactInput />
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
