# orbit-uptime

Monitor externo de disponibilidad de Orbit. Cada 5 minutos GitHub Actions consulta la app desde fuera
de su servidor y avisa por push solo cuando el estado cambia. El código vive en el repo de Orbit
(`scripts/uptime/`); este repo es público solo para que los minutos de Actions sean gratis.

Secretos: `FLEET_HEALTH_TOKEN`, `NTFY_URL`.
