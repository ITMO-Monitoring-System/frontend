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
      <header className="teacher-analytics-heading">
        <div>
          <span>Кабинет преподавателя · Отчёты</span>
          <h2 id="teacher-analytics-title">Аналитика посещаемости</h2>
        </div>
        <button
          type="button"
          className="teacher-analytics-close"
          aria-label="Закрыть аналитику"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="teacher-analytics-body">
        {previewControls}
        <TeacherAnalytics context={context} />
      </div>
    </dialog>
  );
}
