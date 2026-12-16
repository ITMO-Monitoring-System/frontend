# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

## Администрирование и аналитика

Админ-панель разделена на пользователей, направления, группы и предметы. Создание
пользователя отправляет роли и группу вместе с учётными данными одним запросом.
Студенту в этой форме нужно выбрать направление и группу. Редактирование направления
меняет код, название и псевдоним; пустой псевдоним очищается, связи групп сохраняются.

### Журнал лекции

«Открыть» загружает состав групп без подключения камеры. В работающем запуске
зелёная точка означает распознавание за последние 75 секунд, ромб — более старую
отметку. При потере связи или отсутствии свежего кадра дольше 10 секунд статус
неизвестен. В аналитике галочка означает хотя бы одну отметку. Крест возможен
только после подтверждённого завершения с полными данными.

«Аналитика» открывает выбранную лекцию. Текущий запуск обновляется по событиям.
«Вся лекция» показывает сумму по запускам без пауз между ними. Состав групп
соответствует сегодняшнему дню. Кнопка «Обновить» в рабочей панели заново
проверяет запуск, часы, состав и сохранённые наблюдения без запуска камеры.
После восстановления связи и возврата во вкладку клиент повторяет сверку.
Для исключения повторов из HTTP и WebSocket используется ключ
`(lecture_id, run_id, request_id)`. Разные события в один момент сохраняют
число наблюдений и добавляют ноль времени.

### Как считается присутствие

Профиль студента и журнал используют правило сервера. Время между соседними
подтверждёнными отметками одного студента в одном запуске засчитывается,
если интервал не превышает 15 минут. За время до первой и после последней
отметки ничего не начисляется. Если положительных промежутков нет, при наличии
отметок показывается «Мало данных». Точное время можно посмотреть, раскрыв строку.

Доля времени рассчитывается по `present_us` и `actual_duration_us`. Знаменатель
учитывает время от начала до первого запроса остановки. Во время занятия
оценка предварительная. Длительность по расписанию остаётся справочной.
При неизвестных границах или неполных данных видны подтверждённые факты,
а доля не выводится. В профиле доступны только личные посещения.
Старый ответ без нужных полей требует обновления сервиса.

«За период» принимает календарные даты включительно в часовом поясе каждой
площадки. По умолчанию используется Europe/Moscow. Итоговые показатели относятся
только к надёжно завершённым занятиям. Пары «лекция — ИСУ» считаются один раз.
Доля времени за период равна отношению сумм по парам с измеренным временем.
В поле «Оценка данных» можно выбрать исключённые занятия и увидеть причины.
Пороги по умолчанию составляют 80% и 30%. В настройках «Что если» можно
пересчитать только отчёт за период с разрывом от 5 до 900 секунд.
Сброс возвращает стандартные 900 секунд. При превышении 366 дней или
50 000 строк сократите период.

CSV и XLSX в аналитике учитывают все страницы отфильтрованных строк.
Промежуточные расчёты и «Что если» помечены в выгрузке. Две кнопки CSV
под видео выгружают всех распознанных без фильтров панели, включая людей
вне списка. Сводка по лекциям охватывает завершённые запуски, открытые
в этой вкладке. Перед выгрузкой клиент повторно проверяет завершение,
сохранённые наблюдения и журнал каждого запуска.

### Локальное демо обеих ролей

В каталоге `frontend` с Node.js 24 установите зависимости через `npm ci`.
Запустите `npm run demo` и откройте напечатанный адрес с путём `/fizon/`.
По умолчанию это `http://127.0.0.1:5180/fizon/`. Остановить процесс можно
с помощью Ctrl+C в терминале с сервером.

Демо запускает отдельную точку входа Vite, локальные HTTP и WebSocket
и синтетическую камеру. Файлы `.env` проекта не загружаются. Настоящие
учётные данные и камера не нужны. Каждая новая вкладка начинает с физики
16 декабря. Перезагрузка сохраняет запуск. Кнопка «Сбросить демо» восстанавливает
исходное состояние.

- В шапке нажмите «Студент» и раскройте №25 по физике. Это пример по
  восстановленным относительным интервалам 54 отметок. Для проверки одного
  дня укажите 16.12.2026 в обеих границах.
- Кнопка «Преподаватель» возвращает рабочую панель. В меню «Сценарии» можно
  пропустить уведомление, вызвать ошибку журнала или остановки. После пропуска
  нажмите «Обновить» в журнале.
- Для ускоренной проверки откройте «Сценарии» → «100 студентов», затем
  «Сценарии» → «18 100 отметок». Отправляются события за 90 минут в обратном
  порядке и 181 повтор.
- Для проверки часовых поясов выберите в аналитике «Оптика» и №802.
  В Калининграде занятие начинается 8 декабря в 23:59. Отметка после полуночи
  относится к этому же занятию.

### Проверки изменений

```sh
npm test
npm run build
npm run lint
node demo/check.mjs
git diff --check
```

Команда `node demo/check.mjs` проверяет расчёты и выводит три фактических
ответа локального HTTP-сервера с фиксированными часами. Синтетические
примеры хранятся в `demo/`. Отдельные задания и файлы из Downloads не нужны.
