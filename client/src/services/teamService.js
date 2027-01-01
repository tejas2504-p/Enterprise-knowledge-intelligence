import api from './api';

export const getTeams = async (params = {}) => {
  const response = await api.get('/teams', { params });
  return response.data;
};

export const getDepartmentTeams = async (departmentId, params = {}) => {
  const response = await api.get(`/departments/${departmentId}/teams`, { params });
  return response.data;
};

export const getTeam = async (id) => {
  const response = await api.get(`/teams/${id}`);
  return response.data;
};

export const createTeam = async (data) => {
  const response = await api.post('/teams', data);
  return response.data;
};

export const updateTeam = async (id, data) => {
  const response = await api.patch(`/teams/${id}`, data);
  return response.data;
};

export const deleteTeam = async (id, { mode = undefined } = {}) => {
  const response = await api.delete(`/teams/${id}`, {
    params: mode ? { mode } : undefined,
  });
  return response.data;
};

export const getTeamMembers = async (id) => {
  const response = await api.get(`/teams/${id}/members`);
  return response.data;
};

export const addTeamMember = async (id, userId) => {
  const response = await api.post(`/teams/${id}/members`, { userId });
  return response.data;
};

export const removeTeamMember = async (id, userId) => {
  const response = await api.delete(`/teams/${id}/members/${userId}`);
  return response.data;
};

export const assignTeamLead = async (id, userId) => {
  const response = await api.patch(`/teams/${id}/lead`, { userId });
  return response.data;
};
