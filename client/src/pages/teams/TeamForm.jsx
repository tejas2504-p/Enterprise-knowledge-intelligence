import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Layers, Loader2, ShieldAlert } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  getDepartments,
  getEligibleOrganizationMembers,
} from '../../services/departmentService';
import { createTeam, getTeam, updateTeam } from '../../services/teamService';
import {
  canAssignTeamLead,
  canManageDepartment,
  canManageTeam,
} from '../../utils/permissions';
import { Button } from '../../components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/Card';
import { LoadingSpinner } from '../../components/ui/LoadingState';

export default function TeamForm() {
  const { id, departmentId } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const { user } = useAuth();

  const [formData, setFormData] = useState({
    name: '',
    description: '',
    department: departmentId || '',
    teamLead: '',
    members: [],
    status: 'active',
  });
  const [departments, setDepartments] = useState([]);
  const [eligibleUsers, setEligibleUsers] = useState([]);
  const [loadedTeam, setLoadedTeam] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const requests = [
          getDepartments({ status: 'active' }),
          getEligibleOrganizationMembers().catch(() => ({ data: [] })),
        ];
        if (isEdit) {
          requests.push(getTeam(id));
        }

        const [deptsRes, usersRes, teamRes] = await Promise.all(requests);
        if (!mounted) return;

        const deptList = deptsRes?.data || [];
        setDepartments(deptList);
        setEligibleUsers(usersRes?.data || []);

        if (isEdit && teamRes?.data) {
          const team = teamRes.data;
          setLoadedTeam(team);
          setFormData({
            name: team.name || '',
            description: team.description || '',
            department: team.department?._id || team.department || '',
            teamLead: team.teamLead?._id || team.teamLead || '',
            members: (team.members || []).map((m) => m._id || m),
            status: team.status || 'active',
          });
        } else if (!departmentId && deptList.length > 0) {
          const firstManageable = deptList.find((d) => canManageDepartment(user, d));
          if (firstManageable) {
            setFormData((prev) => ({
              ...prev,
              department: prev.department || firstManageable._id,
            }));
          }
        }
      } catch (err) {
        if (mounted) {
          setError(err.response?.data?.message || 'Failed to load team form data.');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };
    load();
    return () => {
      mounted = false;
    };
  }, [id, departmentId, isEdit, user]);

  const manageableDepartments = useMemo(
    () => departments.filter((d) => canManageDepartment(user, d)),
    [departments, user]
  );

  const selectedDeptObj = useMemo(
    () =>
      departments.find((d) => d._id === formData.department) ||
      (typeof loadedTeam?.department === 'object' ? loadedTeam.department : null),
    [departments, formData.department, loadedTeam]
  );

  const hasPermission = isEdit
    ? loadedTeam
      ? canManageTeam(user, loadedTeam, selectedDeptObj)
      : true
    : departmentId
      ? selectedDeptObj
        ? canManageDepartment(user, selectedDeptObj)
        : manageableDepartments.length > 0
      : manageableDepartments.length > 0;

  const canChangeLead = selectedDeptObj ? canAssignTeamLead(user, selectedDeptObj) : true;
  const canChangeDeptOrStatus = selectedDeptObj ? canManageDepartment(user, selectedDeptObj) : true;

  const toggleMember = (uid) => {
    setFormData((prev) => {
      const exists = prev.members.includes(uid);
      return {
        ...prev,
        members: exists ? prev.members.filter((m) => m !== uid) : [...prev.members, uid],
      };
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cleanName = formData.name.trim();
    if (cleanName.length < 2) {
      setError('Team name must be at least 2 characters long.');
      return;
    }
    if (!formData.department) {
      setError('Please select a parent department.');
      return;
    }

    setSubmitting(true);
    setError('');

    try {
      if (isEdit) {
        const payload = {
          name: cleanName,
          description: formData.description.trim(),
        };
        if (canChangeDeptOrStatus) {
          payload.department = formData.department;
          payload.status = formData.status;
        }
        if (canChangeLead) {
          payload.teamLead = formData.teamLead || null;
        }
        const res = await updateTeam(id, payload);
        navigate(`/teams/${res.data?._id || id}`);
      } else {
        const uniqueInitialMembers = formData.members.filter(
          (mId) => mId && mId !== formData.teamLead
        );
        const res = await createTeam({
          name: cleanName,
          description: formData.description.trim(),
          department: formData.department,
          teamLead: formData.teamLead || null,
          members: uniqueInitialMembers,
        });
        navigate(`/teams/${res.data._id}`);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to save team.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <LoadingSpinner message={isEdit ? 'Loading team...' : 'Preparing form...'} />;
  }

  if (!hasPermission) {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <Card className="border-amber-200 bg-amber-50/50">
          <CardContent className="p-8 text-center space-y-4">
            <ShieldAlert size={36} className="mx-auto text-amber-600" />
            <h2 className="text-lg font-semibold text-slate-900">Access Restricted</h2>
            <p className="text-sm text-slate-600">
              You need department or team administration permission inside an active department to{' '}
              {isEdit ? 'edit this team' : 'create teams'}.
            </p>
            <Button
              variant="outline"
              onClick={() => navigate(departmentId ? `/departments/${departmentId}` : '/teams')}
            >
              Back
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const backTarget = isEdit
    ? `/teams/${id}`
    : departmentId
      ? `/departments/${departmentId}`
      : '/teams';

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => navigate(backTarget)}
        className="gap-2 -ml-2 text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft size={16} />
        <span>Back</span>
      </Button>

      <Card className="border-slate-200 shadow-soft bg-white">
        <form onSubmit={handleSubmit}>
          <CardHeader className="border-b border-slate-100 pb-5">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-primary-50 text-primary-600 rounded-lg">
                <Layers size={22} />
              </div>
              <div>
                <CardTitle className="text-xl font-bold text-slate-900">
                  {isEdit ? 'Edit Team' : 'Create Team'}
                </CardTitle>
                <CardDescription className="text-xs text-slate-500 mt-1">
                  {isEdit
                    ? 'Update team details, parent department, leader, or archive status.'
                    : 'Create a team inside a department and assign its leader and initial members.'}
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
                htmlFor="team-name"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700 flex justify-between"
              >
                <span>
                  Team Name <span className="text-red-500">*</span>
                </span>
                <span className="text-slate-400 font-normal normal-case">
                  {formData.name.length}/100
                </span>
              </label>
              <input
                id="team-name"
                type="text"
                required
                maxLength={100}
                value={formData.name}
                onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Search Infrastructure, Customer Onboarding"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="team-dept"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700"
              >
                Department <span className="text-red-500">*</span>
              </label>
              <select
                id="team-dept"
                required
                disabled={Boolean(departmentId) || !canChangeDeptOrStatus}
                value={formData.department}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, department: e.target.value }))
                }
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 disabled:bg-slate-50"
              >
                <option value="">Select department...</option>
                {manageableDepartments.map((d) => (
                  <option key={d._id} value={d._id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="team-description"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700"
              >
                Description
              </label>
              <textarea
                id="team-description"
                rows={3}
                maxLength={500}
                value={formData.description}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, description: e.target.value }))
                }
                placeholder="Describe this team's scope and responsibilities..."
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="team-lead"
                className="text-xs font-semibold uppercase tracking-wider text-slate-700"
              >
                Team Lead
              </label>
              <select
                id="team-lead"
                disabled={!canChangeLead}
                value={formData.teamLead}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, teamLead: e.target.value }))
                }
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 disabled:bg-slate-50"
              >
                <option value="">Unassigned</option>
                {eligibleUsers.map((u) => (
                  <option key={u._id} value={u._id}>
                    {u.name} ({u.email})
                  </option>
                ))}
              </select>
              <p className="text-xs text-slate-500">
                Only active members of your current organization are eligible.
              </p>
            </div>

            {!isEdit && eligibleUsers.length > 0 && (
              <div className="space-y-2">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-700 block">
                  Initial Members
                </label>
                <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {eligibleUsers.map((u) => {
                    const isLead = formData.teamLead === u._id;
                    const checked = isLead || formData.members.includes(u._id);
                    return (
                      <label
                        key={u._id}
                        className="flex items-center justify-between px-3 py-2 text-sm hover:bg-slate-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            disabled={isLead}
                            checked={checked}
                            onChange={() => toggleMember(u._id)}
                            className="rounded border-slate-300 text-primary-600"
                          />
                          <span className="font-medium text-slate-800">{u.name}</span>
                          <span className="text-xs text-slate-500">{u.email}</span>
                        </div>
                        {isLead && (
                          <span className="text-xs text-primary-600 font-medium">
                            Auto-included as Team Lead
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {isEdit && (
              <div className="space-y-1.5">
                <label
                  htmlFor="team-status"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-700"
                >
                  Status
                </label>
                <select
                  id="team-status"
                  disabled={!canChangeDeptOrStatus}
                  value={formData.status}
                  onChange={(e) => setFormData((prev) => ({ ...prev, status: e.target.value }))}
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 disabled:bg-slate-50"
                >
                  <option value="active">Active</option>
                  <option value="archived">Archived</option>
                </select>
              </div>
            )}

            <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
              <Button variant="outline" onClick={() => navigate(backTarget)} disabled={submitting}>
                Cancel
              </Button>
              <Button type="submit" disabled={submitting} className="gap-2 min-w-[130px]">
                {submitting && <Loader2 size={16} className="animate-spin" />}
                <span>{isEdit ? 'Save Team' : 'Create Team'}</span>
              </Button>
            </div>
          </CardContent>
        </form>
      </Card>
    </div>
  );
}
