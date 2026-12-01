import { useState, type FormEvent, type ReactNode } from 'react';
import type { BulkCreateGroupsResult } from '../services/api';
import { apiError } from '../utils/apiError';
import { MAX_BULK_GROUP_CODES, parseBulkGroupCodes } from '../utils/bulkGroupCodes';

type Props = {
  hidden: boolean;
  busy: boolean;
  department: ReactNode;
  departmentName?: string;
  onCreate: (codes: string[]) => Promise<BulkCreateGroupsResult>;
};

export default function AdminBulkGroupForm({
  hidden,
  busy,
  department,
  departmentName,
  onCreate,
}: Props) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [report, setReport] = useState<
    (BulkCreateGroupsResult & { departmentName: string }) | null
  >(null);
  const { codes, skipped, overLimit } = parseBulkGroupCodes(input);
  const canCreate = !!departmentName && codes.length > 0 && !overLimit && !busy;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreate || !departmentName) return;

    setError('');
    setReport(null);
    try {
      const result = await onCreate(codes);
      setReport({
        departmentName,
        created: result.created,
        skipped: [...skipped, ...result.skipped],
      });
      setInput('');
    } catch (failure) {
      setError(
        apiError(
          failure,
          'Не удалось подтвердить создание групп. Проверьте список групп перед повторной отправкой.'
        )
      );
    }
  };

  return (
    <form hidden={hidden} onSubmit={submit}>
      <fieldset disabled={busy || hidden} className="admin-form-grid">
        {department}
        <div className="admin-bulk-workspace">
          <label>
            Коды групп
            <textarea
              aria-describedby="bulk-group-input-help"
              aria-invalid={overLimit || undefined}
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                setError('');
              }}
              placeholder={'P3215, P3216\nP3217'}
              rows={5}
              spellCheck={false}
            />
            <span id="bulk-group-input-help" className="admin-bulk-hint">
              Через запятую или с новой строки. До {MAX_BULK_GROUP_CODES} кодов за раз.
            </span>
          </label>
          <div className="admin-bulk-preview">
            <h4>Предпросмотр</h4>
            {overLimit ? (
              <p className="admin-bulk-warning" role="alert">
                В списке больше {MAX_BULK_GROUP_CODES} кодов. Разделите его на несколько частей.
              </p>
            ) : codes.length || skipped.length ? (
              <>
                <p className="admin-bulk-hint" role="status">
                  К отправке — {codes.length}. Будет пропущено — {skipped.length}.
                </p>
                <div className="admin-bulk-list">
                  <ul aria-label="К отправке" className="admin-bulk-codes">
                    {codes.map((code) => (
                      <li key={code}>{code}</li>
                    ))}
                  </ul>
                  <ul aria-label="Будет пропущено" className="admin-bulk-skips">
                    {skipped.map(({ code, reason }, index) => (
                      <li key={index}>
                        <span>{code}</span>
                        <small>{reason}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            ) : (
              <p className="admin-bulk-hint">
                Здесь появятся коды из списка и результаты проверки.
              </p>
            )}
          </div>
        </div>
        <div className="admin-actions full">
          <button type="submit" className="admin-btn primary" disabled={!canCreate}>
            {busy ? 'Создаём…' : 'Создать группы'}
          </button>
        </div>
      </fieldset>
      {error && (
        <p className="admin-notice error admin-bulk-feedback" role="alert">
          {error}
        </p>
      )}
      {report && (
        <section className="admin-bulk-feedback" aria-label="Результат массового создания">
          <h4>Результат</h4>
          <p className="admin-bulk-hint">{report.departmentName}</p>
          <p className="admin-bulk-report-counts" role="status">
            <span>Создано — {report.created.length}</span>
            <span>Пропущено — {report.skipped.length}</span>
          </p>
          <div className="admin-bulk-list">
            <ul aria-label="Созданные группы" className="admin-bulk-codes">
              {report.created.map(({ code }) => (
                <li key={code}>{code}</li>
              ))}
            </ul>
            <ul aria-label="Пропущенные группы" className="admin-bulk-skips">
              {report.skipped.map(({ code, reason }, index) => (
                <li key={index}>
                  <span>{code}</span>
                  <small>{reason}</small>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
    </form>
  );
}
