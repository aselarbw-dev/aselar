// ProjectTracker/routes/projectRoutes.js
//
// Mounted at /api/projects in index.js
//
//   protectOwner  -> Aselar account holder only
//   protectAny    -> owner OR a logged-in project member
//   requireRole('manager') -> owners always pass; members need the manager role
//
// Foremen and workers can only reach the GET routes, and the controller
// narrows what they see (their own tasks, no money fields).

const express = require('express');
const { protectOwner, protectAny, requireRole } = require('../middleware/projectAuth');
const {
  createProject,
  listProjects,
  getProject,
  updateProject,
  listPhases,
  createPhase,
  updatePhase,
  listTasks,
  createTask,
  updateTask,
  listMembers,
} = require('../controllers/projectController');

const router = express.Router();

// Projects
router.get('/', protectAny, listProjects);
router.post('/', protectOwner, createProject);
router.get('/:projectId', protectAny, getProject);
router.patch('/:projectId', protectOwner, updateProject);

// Phases (owner creates and edits)
router.get('/:projectId/phases', protectAny, listPhases);
router.post('/:projectId/phases', protectOwner, createPhase);
router.patch('/:projectId/phases/:phaseId', protectOwner, updatePhase);

// Tasks (owner and managers create and edit; everyone else reads what is assigned)
router.get('/:projectId/tasks', protectAny, listTasks);
router.post('/:projectId/phases/:phaseId/tasks', protectAny, requireRole('manager'), createTask);
router.patch('/:projectId/tasks/:taskId', protectAny, requireRole('manager'), updateTask);

// Team list for assigning people (owner and managers)
router.get('/:projectId/members', protectAny, requireRole('manager'), listMembers);

module.exports = router;