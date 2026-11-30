const express = require('express');
const { z } = require('zod');
const svc = require('./schedulerService');

/** Scheduler API, mounted at /api/v1/scheduler. Signed-in members with the Scheduler section (module "appointments"). */
const router = express.Router();
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(err => {
  if (err instanceof z.ZodError) return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', error: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
  if (err.status && err.status < 500) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
  next(err);
});
router.use((req, res, next) => (req.auth?.userId ? next() : res.status(401).json({ success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' })));

const send = fn => wrap(async (req, res) => res.json({ success: true, ...(await fn(req)) }));
router.get('/events', send(req => svc.listEvents(req, req.query)));
router.get('/events/:id(\\d+)', send(async req => ({ event: svc.present(await svc.requireEvent(req, req.params.id), req) })));
router.post('/events', send(req => svc.createEvent(req, req.body)));
router.patch('/events/:id(\\d+)', send(req => svc.updateEvent(req, req.params.id, req.body)));
router.delete('/events/:id(\\d+)', send(req => svc.deleteEvent(req, req.params.id)));
router.get('/team', send(req => svc.team(req)));

module.exports = router;
