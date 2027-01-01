import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Building2, Loader2, ShieldAlert } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  createDepartment,
  getDepartment,
  getEligibleOrganizationMembers,
  updateDepartment,
} from '../../services/departmentService';
import {
  canCreateDepartment,
  canDeleteDepartment,
  canManageDepartment,
} from '../../utils/permissions';
import { Button } from '../../components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/Card';
import { LoadingSpinner } from '../../components/ui/LoadingState';

export default function DepartmentForm() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const { user } = useAuth();

  const [formData, setFormData] = useState({
    name: '',
    description: '',
    departmentHead: '',
    status: 'active',
  });
  const [loadedDept, setLoadedDept] = useState(null);
  const [eligibleUsers, setEligibleUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const requests = [getEligibleOrganizationMembers().catch(() => ({ data: [] }))];
        if (isEdit) {
          requests.push(getDepartment(id));
        }
        const [usersRes, deptRes] = await Promise.all(requests);
        if (!mounted) return;

        setEligibleUsers(usersRes?.data || []);

        if (isEdit && deptRes?.data) {
          const dept = deptRes.data;
          setLoadedDept(dept);
          setFormData({
            name: dept.name || '',
            description: dept.description || '',
            departmentHead: dept.departmentHead?._id || dept.departmentHead || '',
            status: dept.status || 'active',
          });
        }
      } catch (err) {
        if (mounted) {
          setError(err.response?.data?.message || 'Failed to load department details.');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };
    load();
    return () => {
      mounted = false;
    };
  }, [id, isEdit]);

  const hasPermission = isEdit
    ? loadedDept
      ? canManageDepartment(user, loadedDept)
      : true
    : canCreateDepartment(user);

  const canChangeHeadOrStatus = isEdit
    ? loadedDept && canDeleteDepartment(user, loadedDept)
    : canCreateDepartment(user);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cleanName = formData.name.trim();
    if (cleanName.length < 2) {
      setError('Department name must be at least 2 characters long.');
      return;
    }

    setSubmitting(true);
    setError('');

    try {
      const payload = {
        name: cleanName,
        description: formData.description.trim(),
      };
      if (canChangeHeadOrStatus) {
        payload.departmentHead = formData.departmentHead || null;
        if (isEdit) {
          payload.status = formData.status;
        }
      }

      if (isEdit) {
        const res = await updateDepartment(id, payload);
        navigate(`/departments/${res.data?._id || id}`);
      } else {
        const res = await createDepartment(payload);
        navigate(`/departments/${res.data._id}`);
      }
    } catch (err) {
      setError(
        err.response?.data?.message || 'Failed to save department. Please check your input.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <LoadingSpinner message={isEdit ? 'Loading department...' : 'Preparing form...'} />;
  }

  if (!hasPermission) {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <Card className="border-amber-200 bg-amber-50/50">
          <CardContent className="p-8 text-center space-y-4">
            <ShieldAlert size={36} className="mx-auto text-amber-600" />
            <h2 className="text-lg font-semibold text-slate-900">Access Restricted</h2>
            <p className="text-sm text-slate-600">
              You do not have permission to {isEdit ? 'edit this department' : 'create departments'}.
            </p>
            <Button variant="outline" onClick={() => navigate('/departments')}>
              Back to Departments
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => navigate(isEdit ? `/departments/${id}` : '/departments')}
        className="gap-2 -ml-2 text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft size={16} />
        <span>{isEdit ? 'Back to Department' : 'Back to Departments'}</span>
      </Button>

      <Card className="border-slate-200 shadow-soft bg-white">
        <form onSubmit={handleSubmit}>
          <CardHeader className="border-b border-slate-100 pb-5">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-primary-50 text-primary-600 rounded-lg">
                <Building2 size={22} />
              </div>
              <div>
                <CardTitle className="text-xl font-bold text-slate-900">
                  {isEdit ? 'Edit Department' : 'Create Department'}
                </CardTitle>
                <CardDescription className="text-xs text-slate-500 mt-1">
                  {isEdit
                    ? 'Update department details, leadership, or archive status within your organization.'
                    : 'Create an organizational department to organize teams and access boundaries.'}
                </CardDescription>
              </div>
            </div>
          </CardHeader>

          <CardContent className="p-6 space-y-5">
            {error && (
              <div className="flex items-center gap-2 p-3 bg-red-50 text-red-700 rounded-lg border border-red-200 text-xs">
                <AlertCircle size={16} className="shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="dept-name"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex justify-between"
              >
                <span>
                  Department Name <span className="text-red-500">*</span>
                </span>
                <span className="text-slate-400 font-normal normal-case">
                  {formData.name.length}/100
                </span>
              </label>
              <input
                id="dept-name"
                type="text"
                required
                maxLength={100}
                value={formData.name}
                onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Platform Engineering, Customer Success"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="dept-description"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex justify-between"
              >
                <span>Description</span>
                <span className="text-slate-400 font-normal normal-case">
                  {formData.description.length}/500
                </span>
              </label>
              <textarea
                id="dept-description"
                rows={3}
                maxLength={500}
                value={formData.description}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, description: e.target.value }))
                }
                placeholder="Describe this department's responsibilities and knowledge domain..."
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="dept-head"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700"
              >
                Department Head
              </label>
              <select
                id="dept-head"
                disabled={!canChangeHeadOrStatus}
                value={formData.departmentHead}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, departmentHead: e.target.value }))
                }
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 disabled:bg-slate-50 disabled:text-slate-500"
              >
                <option value="">Unassigned</option>
                {eligibleUsers.map((u) => (
                  <option key={u._id} value={u._id}>
                    {u.name} ({u.email})
                  </option>
                ))}
              </select>
              <p className="text-xs text-slate-500">
                Only active users within your current organization can be assigned.
              </p>
            </div>

            {isEdit && (
              <div className="space-y-1.5">
                <label
                  htmlFor="dept-status"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-700"
                >
                  Status
                </label>
                <select
                  id="dept-status"
                  disabled={!canChangeHeadOrStatus}
                  value={formData.status}
                  onChange={(e) => setFormData((prev) => ({ ...prev, status: e.target.value }))}
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 disabled:bg-slate-50 disabled:text-slate-500"
                >
                  <option value="active">Active</option>
                  <option value="archived">Archived</option>
                </select>
              </div>
            )}

            <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
              <Button
                variant="outline"
                onClick={() => navigate(isEdit ? `/departments/${id}` : '/departments')}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={submitting} className="gap-2 min-w-[140px]">
                {submitting && <Loader2 size={16} className="animate-spin" />}
                <span>{isEdit ? 'Save Changes' : 'Create Department'}</span>
              </Button>
            </div>
          </CardContent>
        </form>
      </Card>
    </div>
  );
}
