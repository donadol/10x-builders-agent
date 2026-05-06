# Integración con Google Calendar

Guía para configurar la OAuth App de Google, las variables de entorno necesarias y el alcance (scopes) de Calendar.

---

## 1. Crear la OAuth Client en Google Cloud

1. Ve a [Google Cloud Console](https://console.cloud.google.com/) y crea (o selecciona) un proyecto.
2. **APIs & Services → Library** → busca **Google Calendar API** → **Enable**.
3. **APIs & Services → OAuth consent screen** → User Type: **External** → completa los campos requeridos (App name, User support email, Developer contact). En **Scopes** añade:
   - `https://www.googleapis.com/auth/calendar.events`
   - `https://www.googleapis.com/auth/calendar.freebusy`

   En **Test users** agrega tu propio email (mientras la app esté en modo Testing).

4. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:

   | Campo                       | Valor                                                          |
   | --------------------------- | -------------------------------------------------------------- |
   | Application type            | Web application                                                |
   | Name                        | El nombre de tu proyecto                                       |
   | Authorized JavaScript origins | `http://localhost:3000` (en producción, tu dominio HTTPS)    |
   | Authorized redirect URIs    | `http://localhost:3000/api/integrations/google/callback`       |

5. Copia el **Client ID** y **Client Secret**.

---

## 2. Variables de entorno

Agrega las siguientes variables a `apps/web/.env.local` (puedes copiar desde `apps/web/.env.example`):

```env
GOOGLE_CLIENT_ID=tu-client-id
GOOGLE_CLIENT_SECRET=tu-client-secret
```

### Descripción de cada variable

| Variable               | Descripción                                                                  |
| ---------------------- | ---------------------------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`     | Client ID del OAuth Client creado en Google Cloud Console.                   |
| `GOOGLE_CLIENT_SECRET` | Client Secret del OAuth Client. No debe exponerse al cliente.                |

`OAUTH_ENCRYPTION_KEY` ya está definido (lo usa GitHub) — se reutiliza para cifrar los tokens de Google con AES-256-GCM.

---

## 3. Cómo funciona la integración

### Flujo OAuth

1. El usuario va a **Ajustes** y hace clic en **Conectar Google Calendar**.
2. La app redirige a Google (`GET /api/integrations/google`) con `state` aleatorio en cookie HttpOnly, `access_type=offline` y `prompt=consent` (para garantizar `refresh_token` aun en re-conexiones).
3. El usuario autoriza la app en Google.
4. Google redirige al callback (`GET /api/integrations/google/callback`) con `code` y `state`.
5. El servidor valida `state`, intercambia `code` por `{ access_token, refresh_token, expires_in }`, cifra el JSON `{ access_token, refresh_token, expires_at }` con AES-256-GCM y lo guarda en `user_integrations`.
6. El usuario vuelve a Ajustes con la conexión activa.

### Refresh de tokens

Antes de cada llamada al API de Calendar, el servidor revisa `expires_at`. Si quedan menos de 60 segundos, hace `POST https://oauth2.googleapis.com/token` con `grant_type=refresh_token`, recibe un nuevo `access_token`, vuelve a cifrar el JSON y lo persiste en `user_integrations`. Si Google responde `invalid_grant`, la integración se marca como `revoked` y el usuario debe reconectar.

### Herramientas disponibles

| Herramienta            | Descripción                                                                              | Confirmación |
| ---------------------- | ---------------------------------------------------------------------------------------- | ------------ |
| `list_calendar_events` | Lista eventos del calendario primario para un día o rango.                                | No           |
| `find_free_slots`      | Encuentra huecos libres de cierta duración en un rango.                                   | No           |
| `add_calendar_event`   | Crea un evento. Si choca con otro, devuelve sugerencias cercanas en lugar de crearlo.    | Si           |

`add_calendar_event` ejecuta un chequeo de conflictos (`freeBusy`) **antes** de pedir confirmación humana. Si hay choque, no se crea nada y el agente le ofrece al usuario hasta 3 horas alternativas cercanas a la hora propuesta.

### Desconectar

Desde Ajustes → **Desconectar Google**. Esto marca la integración como `revoked`. Para revocar el acceso completamente desde el lado de Google, ve a [https://myaccount.google.com/permissions](https://myaccount.google.com/permissions).
