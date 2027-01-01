/**
 * Express 4 ignores rejected promises, and installFatalHandlers() exits the process on an
 * unhandled rejection. Wrap every route handler so failures become a 500 instead.
 */
export const catchAsync = (fn) =>
    function (req, res, next) {
        return new Promise((resolve) => resolve(fn(req, res, next))).catch(next);
    };

export function safeRouter(router) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        const register = router[method].bind(router);
        router[method] = (route, ...handlers) => register(route, ...handlers.map(catchAsync));
    }
    return router;
}
