import { useContext, useEffect, useRef, useState } from 'react';
import { renderSVG } from 'uqr';
import { parseLanLink } from '@dawa/sync';
import { MAX_FILE } from '@dawa/sync/count-link';
import { AuthContext } from '../auth/context.js';
import { countDrop, TICKET_MS } from '../sync/lan/count-drop.js';
import { useLanStatus } from '../sync/lan/lan-service.js';
import { Button, Modal } from '../ui/components.js';

export function CountWifi(
  props: { pack: File } | { review: (file: File, active: () => boolean) => Promise<boolean> },
) {
  const lan = useLanStatus();
  const auth = useContext(AuthContext);
  const owner = auth?.locked ? null : auth?.user;
  const user = useRef(owner?.id);
  user.current = owner?.id;
  const [code, setCode] = useState<{ svg: string; cancel: () => void; id: string } | null>(null);
  const [note, setNote] = useState('');
  const pack = 'pack' in props;
  const endpoint = lan.mode === 'hub' && lan.connected && lan.link ? parseLanLink(lan.link) : null;
  const fp = endpoint?.fingerprint;
  useEffect(() => {
    if (!code) return;
    function close() {
      code?.cancel();
      setCode(null);
    }
    if (!fp || user.current !== code.id) close();
    const timer = setTimeout(() => {
      close();
      setNote('Code expired. Make a fresh one to retry.');
    }, TICKET_MS);
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
      code.cancel();
    };
  }, [code, fp, owner?.id]);
  if (!endpoint || !owner)
    return (
      <p className="text-xs text-fg-3">
        For direct Wi-Fi transfer, turn on the local network hub in the Windows app. You can also
        use a file.
      </p>
    );
  if ('pack' in props && props.pack.size > MAX_FILE)
    return <p>This catalogue is large. Use the file option.</p>;
  function open() {
    if (!endpoint || !owner) return;
    setNote('');
    const id = owner.id;
    const ticket = countDrop.invite(
      endpoint,
      props,
      () => user.current === id && !document.hidden,
      () => {
        setCode(null);
        setNote(
          pack
            ? 'Check that the phone shows the products.'
            : 'Check the review or error message before continuing.',
        );
      },
    );
    setCode({ svg: renderSVG(ticket.qr, { ecc: 'M', border: 4 }), cancel: ticket.cancel, id });
  }
  return (
    <div className="my-2 space-y-2">
      <Button data-testid="pc-wifi-show" onClick={open}>
        {pack ? 'Share pack over Wi-Fi' : 'Receive over Wi-Fi'}
      </Button>
      {note && <p role="status">{note}</p>}
      {code && code.id === owner.id && (
        <Modal label="Transfer on local Wi-Fi" size="sm">
          <h3 className="font-bold">
            {pack ? 'Send the catalogue to one phone' : 'Receive a count for review'}
          </h3>
          <p className="text-sm">
            On the same Wi-Fi, open Phone Count and tap{' '}
            <strong>{pack ? 'Get pack over Wi-Fi' : 'Send over Wi-Fi'}</strong>. Scan this screen.
            Internet can be off.
          </p>
          <div
            role="img"
            aria-label="One-time Wi-Fi invitation"
            className="mx-auto my-2 max-w-80 bg-white"
            dangerouslySetInnerHTML={{ __html: code.svg }}
          />
          <p className="mb-2 text-sm">
            Only show this to the counter. One use, valid for two minutes.
          </p>
          <Button
            onClick={() => {
              code.cancel();
              setCode(null);
            }}
          >
            Cancel transfer
          </Button>
        </Modal>
      )}
    </div>
  );
}
