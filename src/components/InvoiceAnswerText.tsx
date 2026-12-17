import { useT } from '../lib/i18n';
import { attachInvoiceOpenPaths, splitInvoiceAnswer, type LinkableDocument } from '../lib/invoiceLinks';

export function InvoiceAnswerText({
  text,
  documents,
  onOpenInvoice
}: {
  text: string;
  documents?: LinkableDocument[];
  onOpenInvoice?: (documentId: string) => void;
}) {
  const t = useT();
  const parts = splitInvoiceAnswer(attachInvoiceOpenPaths(text, documents || []));
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'text' ? (
          <span key={index}>{part.text}</span>
        ) : (
          <a
            key={index}
            href={part.href}
            className="font-bold text-ink-800 underline underline-offset-2"
            onClick={(event) => {
              if (!onOpenInvoice) return;
              event.preventDefault();
              onOpenInvoice(part.id);
            }}
          >
            {t('customers.openInvoice')}
          </a>
        )
      )}
    </>
  );
}
