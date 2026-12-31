'use client';
export default function MirrorError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div style={{ fontFamily: 'monospace', padding: 32, color: '#e5e5e5', background: '#0d0d1a', minHeight: '100vh' }}>
      <h2>Mirror hit an error</h2>
      <p style={{ opacity: 0.7, maxWidth: 640 }}>{error.message}</p>
      <button
        style={{ padding: '8px 16px', cursor: 'pointer' }}
        onClick={() => {
          try {
            for (let i = sessionStorage.length - 1; i >= 0; i--) {
              const k = sessionStorage.key(i);
              if (k?.startsWith('hollow:')) sessionStorage.removeItem(k);
            }
          } catch { /* ignore */ }
          reset();
        }}
      >
        Clear Mirror state and retry
      </button>
    </div>
  );
}
