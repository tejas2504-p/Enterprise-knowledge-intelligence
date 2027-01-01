import api from './api';

export const getDepartments = async (params = {}) => {
  const response = await api.get('/departments', { params });
  return response.data;
};

export const getEligibleOrganizationMembers = async () => {
  const response = await api.get('/departments/eligible-members');
  return response.data;
};

export const getDepartment = async (id) => {
  const response = await api.get(`/departments/${id}`);
  return response.data;
};

export const createDepartment = async (data) => {
  const response = await api.post('/departments', data);
  return response.data;
};

export const updateDepartment = async (id, data) => {
  const response = await api.patch(`/departments/${id}`, data);
  return response.data;
};

export const archiveDepartment = async (id) => {
  const response = await api.post(`/departments/${id}/archive`);
  return response.data;
};

export const deleteDepartment = async (id, { force = false } = {}) => {
  const response = await api.delete(`/departments/${id}`, {
    params: force ? { force: true } : undefined,
  });
  return response.data;
};

export const getDepartmentMembers = async (id) => {
  const response = await api.get(`/departments/${id}/members`);
  return response.data;
};

export const assignDepartmentMember = async (id, userId) => {
  const response = await api.post(`/departments/${id}/members`, { userId });
  return response.data;
};

export const removeDepartmentMember = async (id, userId) => {
  const response = await api.delete(`/departments/${id}/members/${userId}`);
  return response.data;
};
