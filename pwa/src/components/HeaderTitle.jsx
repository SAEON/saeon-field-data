import { useStream } from '../stream/StreamContext.jsx';

// Page title in the navy header. On screens that show one monitoring stream, the stream's name is the
// first part of the line underneath ("Rain gauges · 1C Limpopo"). Network-wide screens (Queue, Pheno,
// Analytics, Users) pass streamScoped={false} so they do not suggest they are limited to one stream.
export default function HeaderTitle({ title, subtitle, streamScoped = true }) {
  const { label } = useStream();
  const line = [streamScoped ? label : null, subtitle].filter(Boolean).join(' · ');
  return (
    <div className="flex-1 text-center px-2 min-w-0">
      <div className="text-white text-[17px] font-bold truncate leading-tight">{title}</div>
      {line && <div className="text-white text-[11px] opacity-70 leading-tight truncate mt-0.5">{line}</div>}
    </div>
  );
}
