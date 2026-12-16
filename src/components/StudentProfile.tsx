import { useContext, useEffect, useRef, useState } from 'react'
import { isAxiosError } from 'axios'
import type { AxiosProgressEvent } from 'axios'
import {
  uploadFaces,
  getConsents,
  giveBiometricConsent,
  revokeBiometricConsent,
  getMyFacesMeta,
  getMyFaceBlob,
} from '../services/api'
import { AuthContext } from '../contexts/AuthContext'
import StudentVisitsAnalytics from './StudentVisitsAnalytics'
import ConsentModal from './ConsentModal'
import StudentPersonalDetails from './StudentPersonalDetails'
import {
  BIOMETRIC_CONSENT_TITLE,
  BIOMETRIC_CONSENT_TEXT,
  BIOMETRIC_CONSENT_VERSION,
} from '../legal/consent'
import './student-profile.css'
import './consent.css'

type Slot = 'left' | 'center' | 'right'

function PhotoStatusBadge() {
  const auth = useContext(AuthContext)
  const hasPhotos = auth?.user?.has_photos

  if (hasPhotos === undefined) return null

  return (
    <div
      style={{
        padding: '10px 16px',
        borderRadius: 8,
        marginBottom: 12,
        fontSize: 14,
        fontWeight: 600,
        background: hasPhotos ? '#dcfce7' : '#fef9c3',
        color: hasPhotos ? '#166534' : '#854d0e',
        border: `1px solid ${hasPhotos ? '#bbf7d0' : '#fde68a'}`,
      }}
    >
      {hasPhotos
        ? 'Фото загружены — вас можно распознать на лекции'
        : 'Фото не загружены — загрузите 3 фото для распознавания на лекциях'}
    </div>
  )
}

const SLOT_LABELS: Record<Slot, string> = {
  left: 'Левая',
  center: 'Фронтальная',
  right: 'Правая',
}

const PHOTO_SLOTS: Slot[] = ['left', 'center', 'right']
const MAX_PHOTO_MIB = 5
const MAX_PHOTO_PIXELS = 25_000_000
const PHOTO_ACCEPT = 'image/jpeg,image/png,.jpg,.jpeg,.png'
const MEBIBYTE = 1024 * 1024

type PhotosBySlot<T> = Partial<Record<Slot, T>>
type PhotoDraft = { file: File; url: string }

function photoFileError(file: File, maxPhotoMiB: number): string {
  if (!file.size) return 'файл пустой.'
  if (file.size > maxPhotoMiB * MEBIBYTE) return `размер файла превышает ${maxPhotoMiB} МБ.`
  const type = file.type.toLowerCase()
  if (type === 'image/jpeg' || type === 'image/png') return ''
  if ((!type || type === 'application/octet-stream') && /\.(jpe?g|png)$/i.test(file.name)) return ''
  return 'выберите файл JPEG или PNG.'
}

function photoUploadError(error: unknown, maxPhotoMiB: number): string {
  if (isAxiosError(error)) {
    const status = error.response?.status
    const message = error.response?.data?.error
    if (status === 422) return 'На одной из фотографий не удалось распознать лицо.'
    if (status === 413 && typeof message !== 'string') {
      return `Фотографии слишком большие. Выберите файлы до ${maxPhotoMiB} МБ каждый.`
    }
    if ((status === 400 || status === 403 || status === 413 || status === 415) && typeof message === 'string') {
      return message
    }
  }
  return 'Не удалось сохранить фотографии. Повторите попытку.'
}

function formatUpdated(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function PhotoPicker({
  slot,
  replace = false,
  disabled,
  onSelect,
}: {
  slot: Slot
  replace?: boolean
  disabled: boolean
  onSelect: (slot: Slot, file: File) => void
}) {
  return (
    <label className={replace ? 'photo-slot-action' : 'upload-box'}>
      <input
        type="file"
        accept={PHOTO_ACCEPT}
        aria-label={`${replace ? 'Заменить' : 'Выбрать'} фото: ${SLOT_LABELS[slot]}`}
        aria-describedby="face-upload-limits"
        disabled={disabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          if (file) onSelect(slot, file)
          event.currentTarget.value = ''
        }}
      />
      {replace ? 'Заменить' : (
        <span className="upload-inner">
          <span className="upload-plus" aria-hidden="true">+</span>
          <span>Выбрать</span>
        </span>
      )}
    </label>
  )
}

function StudentFacesUpload() {
  const auth = useContext(AuthContext)
  const currentUserIsu = (auth?.user?.isu ?? auth?.user?.id ?? '').toString().trim()
  const [drafts, setDrafts] = useState<PhotosBySlot<PhotoDraft>>({})
  const [saved, setSaved] = useState<PhotosBySlot<string>>({})
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const [savedLoading, setSavedLoading] = useState<boolean>(false)
  const [maxPhotoMiB, setMaxPhotoMiB] = useState(MAX_PHOTO_MIB)
  const [checkingPhoto, setCheckingPhoto] = useState(false)
  const [photosRefresh, setPhotosRefresh] = useState(0)
  const [savedLoadError, setSavedLoadError] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<number>(0)
  const [biometricConsent, setBiometricConsent] = useState<boolean | null>(null)
  const [consentModalOpen, setConsentModalOpen] = useState(false)
  const [consentBusy, setConsentBusy] = useState(false)
  const [lightbox, setLightbox] = useState<Slot | null>(null)

  const draftsRef = useRef(drafts)
  const savedRef = useRef(saved)
  const checkingPhotoURL = useRef<string | null>(null)

  useEffect(() => {
    return () => {
      if (checkingPhotoURL.current) {
        URL.revokeObjectURL(checkingPhotoURL.current)
        checkingPhotoURL.current = null
      }
      Object.values(draftsRef.current).forEach(({ url }) => URL.revokeObjectURL(url))
      Object.values(savedRef.current).forEach(URL.revokeObjectURL)
    }
  }, [])

  useEffect(() => {
    let mounted = true
    getConsents()
      .then((res) => {
        if (!mounted) return
        const active = (res.data?.consents ?? []).some(
          (c) => c.type === 'biometric' && c.active
        )
        setSavedLoading(active)
        setBiometricConsent(active)
      })
      .catch(() => {
        if (mounted) setBiometricConsent(false)
      })
    return () => {
      mounted = false
    }
  }, [])

  useEffect(() => {
    if (biometricConsent === null) return
    let active = true
    const replaceSaved = (next: PhotosBySlot<string>, timestamp: string | null = null) => {
      Object.values(savedRef.current).forEach(URL.revokeObjectURL)
      savedRef.current = next
      setSaved(next)
      setUpdatedAt(timestamp)
    }
    const load = async () => {
      try {
        const { data: meta } = await getMyFacesMeta()
        if (!active) return
        setMaxPhotoMiB(Math.min(meta.max_photo_mib || MAX_PHOTO_MIB, MAX_PHOTO_MIB))
        if (!biometricConsent || !meta.has_faces) {
          replaceSaved({})
          return
        }
        const responses = await Promise.all(PHOTO_SLOTS.map((slot) => getMyFaceBlob(slot)))
        if (!active) return
        const next: PhotosBySlot<string> = {}
        PHOTO_SLOTS.forEach((slot, index) => {
          next[slot] = URL.createObjectURL(responses[index].data)
        })
        replaceSaved(next, meta.updated_at)
      } catch {
        if (active && biometricConsent) setSavedLoadError(true)
      } finally {
        if (active) setSavedLoading(false)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [biometricConsent, photosRefresh])

  const updateDrafts = (next: PhotosBySlot<PhotoDraft>) => {
    for (const slot of PHOTO_SLOTS) {
      const current = draftsRef.current[slot]
      if (current && current !== next[slot]) URL.revokeObjectURL(current.url)
    }
    draftsRef.current = next
    setDrafts(next)
    setUploadError('')
  }

  const onSelect = async (slot: Slot, file: File) => {
    if (checkingPhotoURL.current) return
    const error = photoFileError(file, maxPhotoMiB)
    if (error) {
      setUploadError(`${SLOT_LABELS[slot]} фотография: ${error}`)
      return
    }

    const url = URL.createObjectURL(file)
    checkingPhotoURL.current = url
    setCheckingPhoto(true)
    setUploadError('')

    let imageError = ''
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (image.naturalWidth * image.naturalHeight > MAX_PHOTO_PIXELS) {
        imageError = 'максимальное разрешение — 25 Мп.'
      }
    } catch {
      imageError = 'выберите исправный файл JPEG или PNG.'
    }

    if (checkingPhotoURL.current !== url) return
    checkingPhotoURL.current = null
    setCheckingPhoto(false)
    if (imageError) {
      URL.revokeObjectURL(url)
      setUploadError(`${SLOT_LABELS[slot]} фотография: ${imageError}`)
      return
    }
    updateDrafts({ ...draftsRef.current, [slot]: { file, url } })
  }

  const removeSlot = (slot: Slot) => {
    const next = { ...draftsRef.current }
    delete next[slot]
    updateDrafts(next)
  }

  const hasNewFiles = PHOTO_SLOTS.some((slot) => drafts[slot])
  const hasAllSaved = PHOTO_SLOTS.every((slot) => saved[slot])
  const hasAllNewFiles = PHOTO_SLOTS.every((slot) => drafts[slot])
  const savedLabel = formatUpdated(updatedAt)

  const canSubmit =
    currentUserIsu.length > 0 &&
    !uploading &&
    !checkingPhoto &&
    !consentBusy &&
    ((hasNewFiles && hasAllSaved) || hasAllNewFiles)

  const refreshPhotos = () => {
    setSavedLoading(true)
    setSavedLoadError(false)
    setPhotosRefresh((value) => value + 1)
  }

  const doUpload = async () => {
    const files: PhotosBySlot<File> = {}
    for (const slot of PHOTO_SLOTS) {
      const file = drafts[slot]?.file
      if (!file) continue
      const error = photoFileError(file, maxPhotoMiB)
      if (error) {
        setUploadError(`${SLOT_LABELS[slot]} фотография: ${error}`)
        return
      }
      files[slot] = file
    }
    setUploadError('')
    setUploading(true)
    setProgress(0)

    try {
      await uploadFaces(files, (ev: AxiosProgressEvent) => {
        const total = ev.total ?? 0
        setProgress(total > 0 ? Math.min(100, Math.round((ev.loaded / total) * 100)) : 0)
      })

      updateDrafts({})
      setProgress(0)
      refreshPhotos()
      void auth?.refresh().catch(() => undefined)
    } catch (err) {
      setUploadError(photoUploadError(err, maxPhotoMiB))
    } finally {
      setUploading(false)
    }
  }

  const handleUpload = () => {
    if (!currentUserIsu) {
      alert('Не удалось определить ISU текущего пользователя')
      return
    }
    if (!canSubmit) return
    if (biometricConsent) {
      void doUpload()
    } else {
      setConsentModalOpen(true)
    }
  }

  const handleAcceptBiometricConsent = async () => {
    setConsentBusy(true)
    try {
      await giveBiometricConsent()
      setSavedLoading(true)
      setBiometricConsent(true)
      setConsentModalOpen(false)
      await doUpload()
    } catch (err) {
      console.error('Ошибка сохранения согласия:', err)
      alert('Не удалось сохранить согласие на обработку биометрии')
    } finally {
      setConsentBusy(false)
    }
  }

  const handleRevokeConsent = async () => {
    if (
      !window.confirm(
        'Отозвать согласие на обработку биометрии? Загруженные фотографии и биометрические данные будут удалены.'
      )
    ) {
      return
    }
    setConsentBusy(true)
    try {
      await revokeBiometricConsent()
      setBiometricConsent(false)
      setSavedLoading(false)
      setSavedLoadError(false)
      Object.values(savedRef.current).forEach(URL.revokeObjectURL)
      savedRef.current = {}
      setSaved({})
      setUpdatedAt(null)
      await auth?.refresh()
      alert('Согласие отозвано, биометрические данные удалены')
    } catch (err) {
      console.error('Ошибка отзыва согласия:', err)
      alert('Не удалось отозвать согласие')
    } finally {
      setConsentBusy(false)
    }
  }

  const submitLabel = hasAllSaved
    ? uploading
      ? 'Сохранение…'
      : 'Сохранить изменения'
    : uploading
      ? 'Загрузка…'
      : 'Загрузить фотографии'

  return (
    <div className="faces-card lowered">
      <div className="faces-header">
        <h3 className="faces-title">Мои фотографии</h3>
        <div className="faces-sub">
          {hasAllSaved
            ? 'Можно заменить любую из фотографий — остальные останутся прежними'
            : 'Загрузите 3 фото: левая, фронтальная, правая'}
          {currentUserIsu ? ` (ISU ${currentUserIsu})` : ''}
        </div>
      </div>

      <div className="faces-body">
        {!currentUserIsu ? (
          <div className="error-text" style={{ marginBottom: 8 }}>
            Сессия не определена. Перезайдите в аккаунт.
          </div>
        ) : null}

        {biometricConsent === true ? (
          <div className="consent-status">
            Согласие на обработку биометрических данных получено.{' '}
            <button
              type="button"
              className="consent-link"
              onClick={handleRevokeConsent}
              disabled={consentBusy || uploading || checkingPhoto}
            >
              Отозвать согласие
            </button>
          </div>
        ) : biometricConsent === false ? (
          <div className="consent-status muted">
            Перед загрузкой фотографий потребуется согласие на обработку
            биометрических персональных данных.
          </div>
        ) : null}

        <div className="faces-sub" id="face-upload-limits">
          JPEG или PNG. До {maxPhotoMiB} МБ и 25 Мп на фотографию.
        </div>
        <div className="slots-row">
          {PHOTO_SLOTS.map((slot) => {
            const draft = drafts[slot]
            const previewUrl = draft?.url ?? saved[slot]
            const label = SLOT_LABELS[slot]
            const disabled = uploading || consentBusy || checkingPhoto

            return (
              <div className="slot" key={slot}>
                <div className="slot-label">{label}</div>
                {previewUrl ? (
                  <>
                    <button
                      type="button"
                      className={`thumb ${draft ? 'thumb-new' : 'thumb-saved'}`}
                      aria-label={`Открыть фото: ${label}`}
                      onClick={() => setLightbox(slot)}
                    >
                      <img src={previewUrl} alt="" className="thumb-img" />
                    </button>
                    <span className={`photo-status ${draft ? 'badge-new' : 'badge-saved'}`}>
                      {draft ? 'Новое' : 'Сохранено'}
                    </span>
                    {draft ? (
                      <button
                        type="button"
                        className="photo-slot-action"
                        disabled={disabled}
                        onClick={() => removeSlot(slot)}
                        aria-label={`Убрать выбранное фото: ${label}`}
                      >
                        Убрать
                      </button>
                    ) : (
                      <PhotoPicker slot={slot} replace disabled={disabled} onSelect={onSelect} />
                    )}
                  </>
                ) : savedLoading ? (
                  <div className="thumb thumb-skeleton" aria-busy="true" />
                ) : (
                  <PhotoPicker slot={slot} disabled={disabled} onSelect={onSelect} />
                )}
              </div>
            )
          })}
        </div>
        {hasAllSaved && savedLabel && <div className="faces-sub">Последнее обновление {savedLabel}</div>}

        {savedLoadError && (
          <div className="error-text" role="status">
            Не удалось обновить сохранённые фотографии.{' '}
            <button type="button" className="consent-link" onClick={refreshPhotos}>
              Повторить загрузку
            </button>
          </div>
        )}
        {uploadError && <div className="error-text" role="alert">{uploadError}</div>}

        {uploading && (
          <div className="progress-row">
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${progress}%` }} />
            </div>
            <div className="progress-label">{progress}%</div>
          </div>
        )}

        <div className="actions-row">
          <button
            className="btn primary"
            onClick={handleUpload}
            disabled={!canSubmit}
            type="button"
          >
            {submitLabel}
          </button>
          {hasNewFiles && !uploading ? (
            <button
              className="btn ghost"
              type="button"
              disabled={checkingPhoto}
              onClick={() => updateDrafts({})}
            >
              Отменить изменения
            </button>
          ) : null}
        </div>
      </div>

      {lightbox && (
        <dialog
          className="faces-lightbox"
          aria-label={`Фотография: ${SLOT_LABELS[lightbox]}`}
          ref={(dialog) => {
            if (dialog && !dialog.open) dialog.showModal()
          }}
          onClose={() => setLightbox(null)}
          onClick={(event) => {
            if (event.target === event.currentTarget) event.currentTarget.close()
          }}
        >
          <img
            src={drafts[lightbox]?.url ?? saved[lightbox]}
            alt={SLOT_LABELS[lightbox]}
            className="faces-lightbox-img"
          />
          <button
            className="faces-lightbox-close"
            type="button"
            onClick={(event) => event.currentTarget.closest('dialog')?.close()}
            aria-label="Закрыть фото"
          >
            ×
          </button>
        </dialog>
      )}

      <ConsentModal
        open={consentModalOpen}
        title={BIOMETRIC_CONSENT_TITLE}
        text={BIOMETRIC_CONSENT_TEXT}
        version={BIOMETRIC_CONSENT_VERSION}
        onClose={() => setConsentModalOpen(false)}
        onAccept={handleAcceptBiometricConsent}
        acceptLabel="Принять и загрузить"
        busy={consentBusy}
      />
    </div>
  )
}

export default function StudentsProfile() {
  const user = useContext(AuthContext)?.user
  const isu = user?.isu ?? user?.id
  return (
    <div key={isu} className="student-profile-page" style={{ maxWidth: 1000, margin: '0 auto', padding: 16 }}>
      <h2>Профиль студента</h2>
      <StudentPersonalDetails />
      <PhotoStatusBadge />
      <StudentFacesUpload />
      {isu && <StudentVisitsAnalytics isu={isu} />}
    </div>
  )
}
