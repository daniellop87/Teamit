#!/bin/sh
# Entrada del contenedor del agente. El contenedor no tiene red (--network none): la unica salida es el socket del proxy de
# salida de Teamit, que filtra los destinos. Aqui se convierte ese socket en 127.0.0.1:3128 (HTTP_PROXY/HTTPS_PROXY ya apuntan alli).
set -eu
if [ -S /run/teamit/egress.sock ]; then
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/teamit/egress.sock &
  # espera (hasta 3 s) a que el puente este listo antes de lanzar al agente
  i=0
  while [ $i -lt 30 ] && ! nc -z 127.0.0.1 3128 2>/dev/null; do i=$((i + 1)); sleep 0.1; done
fi
exec "$@"
