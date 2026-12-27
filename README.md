# Словарь

Английский словарь с переводом на русский и украинский. Cloudflare Workers: API для Android-приложения.

## Деплой
Workers & Pages → Create application → выбрать этот репозиторий. Имя воркера: `slovar`.
Или из терминала: `npm install && npm run deploy`.

## API
- `/api/word?q=happy`
- `/api/translate?text=hello&from=en&to=ru` (или `uk`)
- `/api/audio?u=...`
- `/api/check` показывает, что видит сторонний сервер
