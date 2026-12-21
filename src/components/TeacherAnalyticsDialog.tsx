import { useLayoutEffect, useRef, type ReactNode } from 'react';
import TeacherAnalytics, { type AnalyticsContext } from './TeacherAnalytics';

export default function TeacherAnalyticsDialog({
  onClose,
  previewControls,
  context,
}: {
  onClose: () => void;
  previewControls?: ReactNode;
  context?: AnalyticsContext;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();

    return () => {
      element.close();
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        document.activeElement !== opener
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      className="teacher-analytics-dialog"
      ref={dialog}
      aria-labelledby="teacher-analytics-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <TeacherAnalytics context={context} onClose={onClose} previewControls={previewControls} />
    </dialog>
  );
}
