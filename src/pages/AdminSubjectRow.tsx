import { isAxiosError } from 'axios';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Subject } from '../types';
import { apiError } from '../utils/apiError';

type Props = {
  subject: Subject;
  editing: boolean;
  actionsDisabled: boolean;
  saving: boolean;
  onEdit: () => void;
  onClose: () => void;
  onSave: (id: number, name: string) => Promise<void>;
  onDelete: () => void;
};

export default function AdminSubjectRow({
  subject,
  editing,
  actionsDisabled,
  saving,
  onEdit,
  onClose,
  onSave,
  onDelete,
}: Props) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const nextName = name.trim();

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else if (restoreFocus.current) {
      editButtonRef.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing]);

  function closeEditor() {
    restoreFocus.current = true;
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || nextName === subject.name) return;
    if (!nextName) {
      setError('Введите название предмета.');
      return;
    }
    if ([...nextName].length > 125) {
      setError('Название должно содержать не больше 125 символов.');
      return;
    }

    setError('');
    try {
      await onSave(subject.id, nextName);
      closeEditor();
    } catch (requestError) {
      setError(
        isAxiosError(requestError) && requestError.response?.status === 409
          ? 'Предмет с таким названием уже есть.'
          : apiError(requestError, 'Не удалось сохранить название. Попробуйте ещё раз.')
      );
    }
  }

  if (editing) {
    return (
      <tr className="admin-subject-editing">
        <td colSpan={2}>
          <form
            aria-label="Переименование предмета"
            aria-busy={saving}
            onSubmit={submit}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !saving) {
                event.preventDefault();
                closeEditor();
              }
            }}
          >
            <fieldset className="admin-subject-form" disabled={saving}>
              <label>
                Название предмета
                <input
                  ref={inputRef}
                  type="text"
                  required
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <div className="admin-actions">
                <button className="admin-btn" type="button" onClick={closeEditor}>
                  Отменить
                </button>
                <button className="admin-btn primary" type="submit" disabled={nextName === subject.name}>
                  {saving ? 'Сохраняем…' : 'Сохранить'}
                </button>
              </div>
              {error && <p id={errorId} className="admin-subject-error" role="alert">{error}</p>}
            </fieldset>
          </form>
        </td>
      </tr>
    );
  }

  return (
    <tr>
      <td>{subject.name}</td>
      <td>
        <div className="admin-actions">
          <button
            ref={editButtonRef}
            className="admin-btn small"
            type="button"
            aria-label={`Переименовать предмет «${subject.name}»`}
            disabled={actionsDisabled}
            onClick={() => {
              setName(subject.name);
              setError('');
              onEdit();
            }}
          >
            Переименовать
          </button>
          <button className="admin-btn danger small" type="button" disabled={actionsDisabled} onClick={onDelete}>
            Удалить
          </button>
        </div>
      </td>
    </tr>
  );
}
