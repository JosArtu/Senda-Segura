export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) =>
  new HttpError(400, 'solicitud_invalida', message, details);
export const unauthorized = (message = 'Se requiere iniciar sesión.') =>
  new HttpError(401, 'no_autenticado', message);
export const forbidden = (message = 'No tienes permiso para esta acción.') =>
  new HttpError(403, 'sin_permiso', message);
export const notFound = (message = 'Recurso no encontrado.') =>
  new HttpError(404, 'no_encontrado', message);
export const conflict = (message, details) => new HttpError(409, 'conflicto', message, details);

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'no_encontrado', message: 'Ruta no encontrada.' } });
}

// Express 5 forwards rejected promises here. Internal details are never sent to clients.
export function errorHandler(logger) {
  return (error, req, res, next) => {
    // A failure after the response started (a download or event stream) cannot become a JSON
    // error; log it and close the connection.
    if (res.headersSent) {
      logger.error(
        `Error tras iniciar la respuesta en ${req.method} ${req.originalUrl.split('?')[0]}: ${error?.message ?? error}`,
      );
      return res.destroy();
    }
    if (error instanceof HttpError) {
      const body = { error: { code: error.code, message: error.message } };
      if (error.details) body.error.details = error.details;
      if (error.headers) res.set(error.headers);
      return res.status(error.status).json(body);
    }
    if (error?.type === 'entity.parse.failed') {
      return res
        .status(400)
        .json({ error: { code: 'json_invalido', message: 'El cuerpo no es JSON válido.' } });
    }
    if (error?.type === 'entity.too.large') {
      return res
        .status(413)
        .json({ error: { code: 'demasiado_grande', message: 'El cuerpo es demasiado grande.' } });
    }
    if (error?.type === 'encoding.unsupported' || error?.status === 415) {
      return res
        .status(415)
        .json({ error: { code: 'tipo_no_soportado', message: 'Tipo de contenido no soportado.' } });
    }
    logger.error(
      `Error no controlado en ${req.method} ${req.originalUrl.split('?')[0]}: ${error?.stack ?? error}`,
    );
    return res
      .status(500)
      .json({ error: { code: 'error_interno', message: 'Ocurrió un error interno.' } });
  };
}
