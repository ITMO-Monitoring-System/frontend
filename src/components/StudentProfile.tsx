import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { isAxiosError } from 'axios'
import type { AxiosProgressEvent } from 'axios'
import {
  uploadFaces,
  getVisitSubjects,
  getVisitLecturesBySubject,
  getConsents,
  giveBiometricConsent,
  revokeBiometricConsent,
  getMyFacesMeta,
  getMyFaceBlob,
} from '../services/api'
import { AuthContext } from '../contexts/AuthContext'
import type { Subject as SubjectType } from '../types'
import ConsentModal from './ConsentModal'
import StudentPersonalDetails from './StudentPersonalDetails'
import {
  BIOMETRIC_CONSENT_TITLE,
  BIOMETRIC_CONSENT_TEXT,
  BIOMETRIC_CONSENT_VERSION,
} from '../legal/consent'
import './student-profile.css'
import './student-visits.css'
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
    setSavedLoading(biometricConsent)
    setSavedLoadError(false)
    const replaceSaved = (next: PhotosBySlot<string>, timestamp: string | null = null) => {
      Object.values(savedRef.current).forEach(URL.revokeObjectURL)
      savedRef.current = next
      setSaved(next)
      setUpdatedAt(timestamp)
    }
    if (!biometricConsent) replaceSaved({})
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
      setPhotosRefresh((value) => value + 1)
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
            <button type="button" className="consent-link" onClick={() => setPhotosRefresh((value) => value + 1)}>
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



type VisitItem = {
  date: string
  lecture_id: number
  present_seconds: number
  teacher_isu?: string
}

function StudentVisitsAnalytics() {
  const [subjects, setSubjects] = useState<SubjectType[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [dateFrom, setDateFrom] = useState<string>('')
  const [dateTo, setDateTo] = useState<string>('')
  const [order, setOrder] = useState<'desc' | 'asc'>('desc')
  const [page, setPage] = useState<number>(1)
  const [pageSize, setPageSize] = useState<number>(20)
  const [gapSeconds, setGapSeconds] = useState<number>(1) // базовый gap = 1s
  const [items, setItems] = useState<VisitItem[]>([])
  const [meta, setMeta] = useState<{ page: number; page_size: number; total: number }>({
    page: 1,
    page_size: 20,
    total: 0,
  })
  const [loadingSubjects, setLoadingSubjects] = useState(false)
  const [loadingLectures, setLoadingLectures] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    setLoadingSubjects(true)
    setError(null)

    getVisitSubjects()
      .then((res) => {
        const s = (res.data?.subjects ?? []) as SubjectType[]
        if (!mounted) return
        setSubjects(s)
        if (s.length > 0) setSelected((prev) => prev ?? s[0].id)
      })
      .catch((err) => {
        console.error('Не удалось загрузить subjects из /api/visits/lectures/subjects', err)
        setError('Не удалось загрузить предметы посещений')
        setSubjects([])
        setSelected(null)
      })
      .finally(() => {
        if (mounted) setLoadingSubjects(false)
      })

    return () => {
      mounted = false
    }
  }, [])

  const loadLectures = async (subjectId: number | null, opts?: { resetPage?: boolean }) => {
    if (!subjectId) return
    const p = opts?.resetPage ? 1 : page
    setLoadingLectures(true)
    setError(null)

    try {
      const res = await getVisitLecturesBySubject(subjectId, {
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        order,
        page: p,
        page_size: pageSize,
        gap_seconds: gapSeconds,
      })

      const data = res.data
      const itemsFromApi = Array.isArray(data?.items) ? (data.items as VisitItem[]) : []
      const metaFromApi = data?.meta ?? { page: p, page_size: pageSize, total: itemsFromApi.length }
      setItems(itemsFromApi)
      setMeta(metaFromApi)
      setPage(metaFromApi.page ?? p)
    } catch (err: any) {
      console.error('Ошибка загрузки лекций (/api/visits/lectures/{subject_id}):', err)
      setError('Не удалось загрузить лекции для выбранного предмета')
      setItems([])
      setMeta({ page: p, page_size: pageSize, total: 0 })
    } finally {
      setLoadingLectures(false)
    }
  }

  useEffect(() => {
    if (selected !== null) loadLectures(selected, { resetPage: true })
  }, [selected, order, pageSize, gapSeconds])

  useEffect(() => {
    if (selected !== null) {
      const t = setTimeout(() => loadLectures(selected, { resetPage: true }), 300)
      return () => clearTimeout(t)
    }
  }, [dateFrom, dateTo, selected])

  const totalPages = useMemo(() => {
    const ps = meta.page_size || pageSize
    return Math.max(1, Math.ceil((meta.total || 0) / ps))
  }, [meta, pageSize])

  const onPrev = () => {
    if (page <= 1 || selected === null) return
    const np = page - 1
    setPage(np)
    // load with new page
    getVisitLecturesBySubject(selected, {
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      order,
      page: np,
      page_size: pageSize,
      gap_seconds: gapSeconds,
    })
      .then((res) => {
        const data = res.data
        const itemsFromApi = Array.isArray(data?.items) ? (data.items as VisitItem[]) : []
        const metaFromApi = data?.meta ?? { page: np, page_size: pageSize, total: itemsFromApi.length }
        setItems(itemsFromApi)
        setMeta(metaFromApi)
        setPage(metaFromApi.page ?? np)
      })
      .catch((err) => {
        console.error('Ошибка при перелистывании назад:', err)
        setError('Не удалось загрузить страницу')
      })
  }

  const onNext = () => {
    if (page >= totalPages || selected === null) return
    const np = page + 1
    setPage(np)
    getVisitLecturesBySubject(selected, {
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      order,
      page: np,
      page_size: pageSize,
      gap_seconds: gapSeconds,
    })
      .then((res) => {
        const data = res.data
        const itemsFromApi = Array.isArray(data?.items) ? (data.items as VisitItem[]) : []
        const metaFromApi = data?.meta ?? { page: np, page_size: pageSize, total: itemsFromApi.length }
        setItems(itemsFromApi)
        setMeta(metaFromApi)
        setPage(metaFromApi.page ?? np)
      })
      .catch((err) => {
        console.error('Ошибка при перелистывании вперёд:', err)
        setError('Не удалось загрузить страницу')
      })
  }

  const formatSeconds = (s: number) => {
    if (!s) return '0s'
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const sec = s % 60
    return `${h ? h + 'h ' : ''}${m ? m + 'm ' : ''}${sec ? sec + 's' : ''}`.trim()
  }

  return (
    <div className="visits-card" style={{ marginTop: 18 }}>
      <div className="visits-header">
        <div className="visits-title">Аналитика посещаемости — лекции</div>
        <div className="visits-controls">
          <div className="control-row">
            <label className="label">Предмет</label>
            <div className="select-wrap">
              <select
                value={selected ?? ''}
                onChange={(e) => {
                  const val = e.target.value ? Number(e.target.value) : null
                  setSelected(val)
                  setPage(1)
                }}
                disabled={loadingSubjects}
              >
                <option value="" disabled>
                  {loadingSubjects ? 'Загрузка...' : 'Выберите предмет'}
                </option>
                {subjects.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="control-row">
            <label className="label">Период с</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value)
                setPage(1)
              }}
            />
            <label className="label">по</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value)
                setPage(1)
              }}
            />
          </div>

          <div className="control-row small">
            <label className="label">Сортировка</label>
            <select value={order} onChange={(e) => setOrder(e.target.value as 'asc' | 'desc')}>
              <option value="desc">По убыванию</option>
              <option value="asc">По возрастанию</option>
            </select>
            <label className="label">Стр.</label>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value))
                setPage(1)
              }}
            >
              <option value={10}>10</option>
              <option value={20}>20</option>
              <option value={50}>50</option>
            </select>
            <label className="label">Gap sec</label>
            <input
              type="number"
              min={0}
              value={gapSeconds ?? ''}
              onChange={(e) => setGapSeconds(e.target.value ? Number(e.target.value) : 1)}
            />
          </div>
        </div>
      </div>

      <div className="visits-body">
        {error && <div className="visits-error">{error}</div>}

        {subjects.length === 0 && !loadingSubjects ? (
          <div className="muted" style={{ padding: 16 }}>
            Нет предметов посещений (нет записей в visits)
          </div>
        ) : (
          <>
            <div className="visits-table-wrap">
              <table className="visits-table">
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th>Lecture ID</th>
                    <th>Время присутствия</th>
                    <th>Преподаватель ISU</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingLectures ? (
                    <tr>
                      <td colSpan={4} className="muted">
                        Загрузка...
                      </td>
                    </tr>
                  ) : items.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="muted">
                        Нет данных
                      </td>
                    </tr>
                  ) : (
                    items.map((it) => (
                      <tr key={`${it.lecture_id}_${it.date}`}>
                        <td>{new Date(it.date).toLocaleString()}</td>
                        <td>{it.lecture_id}</td>
                        <td>{it.present_seconds ? formatSeconds(it.present_seconds) : 'Недостаточно наблюдений'}</td>
                        <td>{it.teacher_isu ?? '-'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="visits-footer">
              <div className="pagination">
                <button onClick={onPrev} disabled={page <= 1}>
                  ‹ Prev
                </button>
                <div className="page-info">
                  Страница {meta.page} из {totalPages} • Всего записей: {meta.total}
                </div>
                <button onClick={onNext} disabled={page >= totalPages}>
                  Next ›
                </button>
              </div>

              <div className="actions">
                <button
                  className="btn"
                  onClick={() => {
                    if (selected) loadLectures(selected, { resetPage: true })
                  }}
                >
                  Обновить
                </button>
                <button
                  className="btn ghost"
                  onClick={() => {
                    setDateFrom('')
                    setDateTo('')
                    setOrder('desc')
                    setGapSeconds(1)
                    setPageSize(20)
                    if (selected) loadLectures(selected, { resetPage: true })
                  }}
                >
                  Сбросить
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}


export default function StudentsProfile() {
  return (
    <div className="student-profile-page" style={{ maxWidth: 1000, margin: '0 auto', padding: 16 }}>
      <h2>Профиль студента</h2>
      <StudentPersonalDetails />
      <PhotoStatusBadge />
      <StudentFacesUpload />
      <StudentVisitsAnalytics />
    </div>
  )
}
