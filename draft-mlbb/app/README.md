# Draft MLBB — Prototipo v2.1

Asistente local y gratuito en español para Mobile Legends: Bang Bang. Incluye la gestión interna de un receptor AirPlay libre basado en UxPlay: no necesitas AirServer, cuenta ni clave de activación.

## Requisitos
- Windows 10/11 con Python 3.10 o superior.
- Chrome o Edge de escritorio.
- iPhone y PC en la misma red Wi-Fi.
- Tesseract OCR recomendado para leer nombres y fases.

## Arranque
1. Extrae el ZIP.
2. Haz doble clic en `iniciar.bat`.
3. Se abrirá `http://localhost:3003`.
4. Pulsa **Activar receptor AirPlay gratuito**.

La primera vez, Draft MLBB instala automáticamente el componente libre UxPlay mediante winget y lo configura como **Draft MLBB**. Windows puede pedir permiso de administrador o de firewall; permite el acceso en red privada. Las siguientes veces solo lo inicia.

## Conectar el iPhone
1. Espera a que Draft MLBB diga **Receptor activo**.
2. En el iPhone abre **Centro de control → Duplicar pantalla**.
3. Elige **Draft MLBB**.
4. Cuando aparezca la ventana del receptor en el PC, vuelve a Draft MLBB y pulsa **Compartir ventana del receptor**.
5. Elige esa ventana en el selector del navegador.

## Primera calibración
1. Entra a una pantalla de draft o carga una captura completa.
2. Activa **Calibrar**.
3. Arrastra los recuadros sobre fase, baneos, cinco aliados y cinco rivales.
4. Desactiva **Calibrar** y pulsa **Analizar ahora**.
5. Corrige manualmente cualquier héroe equivocado.

## Qué hace
- Receptor AirPlay gratuito gestionado desde la app.
- Distingue de forma asistida lobby, clásica, clasificatoria, baneos, selección, ajuste y carga.
- Registra aliados, rivales y baneos con corrección manual.
- Recomienda tres counters según rivales, aliados, línea, favoritos y baneos.
- Genera build, hechizo y emblema orientativos.
- Incluye modo demo paso a paso.
- No toca tu cuenta, no automatiza picks y no modifica el juego.

## Límites honestos de esta v2
- El componente receptor libre se descarga una sola vez en el primer uso porque es un binario grande; después queda instalado y Draft MLBB lo arranca internamente.
- El catálogo inicial es parcial, no incluye todavía todos los héroes.
- Las skins pueden confundir el retrato; por eso el nombre OCR y la corrección manual mandan.
- En clásica no puede recomendar counters rivales antes de que los rivales sean visibles.
- Los counters/builds son una base de reglas para probar el flujo; deben actualizarse por parche y rango.
