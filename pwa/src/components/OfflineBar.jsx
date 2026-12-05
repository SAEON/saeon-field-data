// "Working offline" — shown while the app has switched to the device because the connection is missing or
// too poor to use (see services/link.js). Everything entered is saved on the device and sends by itself once
// the connection has improved, so there is nothing to do and no reason to wait. Taps pass through it.
import { useEffect, useState } from 'react';
import { isLinkDown, subscribeLink } from '../services/link.js';
import { useAuth } from '../auth/AuthContext.jsx';

export default function OfflineBar() {
  const [offline, setOffline] = useState(isLinkDown());
  useEffect(() => subscribeLink(setOffline), []);

  const auth = useAuth();

  if (!offline || !auth?.id) return null;   // only once signed in (the sign-in screen has its own messages)
  return (
    <div role="status" aria-live="polite"
      style={{
        position: 'fixed', left: 12, right: 12, bottom: 76, zIndex: 99,
        maxWidth: 520, margin: '0 auto', pointerEvents: 'none',
        background: '#37474F', color: '#fff', borderRadius: 10,
        padding: '8px 12px', fontSize: 12, lineHeight: 1.4, textAlign: 'center',
        boxShadow: '0 2px 10px rgba(0,0,0,0.2)',
      }}>
      Working offline. Your changes are saved on this device and will send when the connection improves.
    </div>
  );
}
