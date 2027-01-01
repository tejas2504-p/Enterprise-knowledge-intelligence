import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Building2,
  Crown,
  Edit3,
  Layers,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getEligibleOrganizationMembers } from '../../services/departmentService';
import {
  addTeamMember,
  assignTeamLead,
  deleteTeam,
  getTeam,
  removeTeamMember,
} from '../../services/teamService';
import {
  canAssignTeamLead,
  canManageDepartment,
  canManageTeam,
  formatRoleLabel,
} from '../../utils/permissions';
import { formatDate } from '../../utils/formatters';
import { StatusBadge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/Card';
import { ConfirmationDialog } from '../../components/ui/ConfirmationDialog';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingState';
import { StatCard } from '../../components/ui/StatCard';

export default function TeamDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();

  const [team, setTeam] = useState(null);
  const [eligibleUsers, setEligibleUsers] = useState([]);
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [selectedLeadId, setSelectedLeadId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [confirmState, setConfirmState] = useState(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const refreshTeam = useCallback(async () => {
    setError('');
    try {
      const [teamRes, usersRes] = await Promise.all([
        getTeam(id),
        getEligibleOrganizationMembers().catch(() => ({ data: [] })),
      ]);
      const data = teamRes.data;
      setTeam(data);
      setEligibleUsers(usersRes?.data || []);
      setSelectedLeadId(data?.teamLead?._id || data?.teamLead || '');
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load team details.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const [teamRes, usersRes] = await Promise.all([
          getTeam(id),
          getEligibleOrganizationMembers().catch(() => ({ data: [] })),
        ]);
        if (!mounted) return;
        const data = teamRes.data;
        setTeam(data);
        setEligibleUsers(usersRes?.data || []);
        setSelectedLeadId(data?.teamLead?._id || data?.teamLead || '');
      } catch (err) {
        if (mounted) {
          setError(err.response?.data?.message || 'Failed to load team details.');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };
    init();
    return () => {
      mounted = false;
    };
  }, [id]);

  const handleAddMember = async (e) => {
    e.preventDefault();
    if (!selectedMemberId) return;
    setBusyAction('add-member');
    setActionError('');
    try {
      await addTeamMember(id, selectedMemberId);
      setSelectedMemberId('');
      await refreshTeam();
    } catch (err) {
      setActionError(err.response?.data?.message || 'Failed to add member to team.');
    } finally {
      setBusyAction('');
    }
  };

  const handleAssignLead = async (e) => {
    e.preventDefault();
    setBusyAction('assign-lead');
    setActionError('');
    try {
      await assignTeamLead(id, selectedLeadId || null);
      await refreshTeam();
    } catch (err) {
      setActionError(err.response?.data?.message || 'Failed to assign team leader.');
    } finally {
      setBusyAction('');
    }
  };

  const handleConfirm = async () => {
    if (!confirmState) return;
    setConfirmLoading(true);
    setActionError('');
    try {
      if (confirmState.type === 'remove-member') {
        await removeTeamMember(id, confirmState.member._id);
        setConfirmState(null);
        await refreshTeam();
      } else if (confirmState.type === 'archive-team') {
        await deleteTeam(id, { mode: 'archive' });
        setConfirmState(null);
        await refreshTeam();
      } else if (confirmState.type === 'delete-team') {
        await deleteTeam(id);
        navigate(deptId ? `/departments/${deptId}` : '/teams');
      }
    } catch (err) {
      setActionError(err.response?.data?.message || 'Team update failed.');
      setConfirmState(null);
    } finally {
      setConfirmLoading(false);
    }
  };

  if (loading) {
    return <LoadingSpinner message="Loading team details..." />;
  }

  if (error || !team) {
    return (
      <div className="max-w-3xl mx-auto py-12 space-y-4">
        <div className="p-6 bg-red-50 border border-red-200 rounded-xl text-red-700 flex items-center gap-3">
          <AlertCircle size={20} className="shrink-0" />
          <p className="text-sm font-medium">{error || 'Team not found.'}</p>
        </div>
        <Button variant="outline" onClick={() => navigate('/teams')} className="gap-2">
          <ArrowLeft size={16} />
          Back to Teams
        </Button>
      </div>
    );
  }

  const deptObj = typeof team.department === 'object' ? team.department : null;
  const deptId = deptObj?._id || team.department;
  const canEdit = canManageTeam(user, team, deptObj);
  const canManageDept = deptObj ? canManageDepartment(user, deptObj) : canEdit;
  const canAssignLead = deptObj ? canAssignTeamLead(user, deptObj) : false;
  const isArchived = team.status === 'archived' || deptObj?.status === 'archived';

  const members = Array.isArray(team.members) ? team.members : [];
  const leadId = team.teamLead?._id || team.teamLead || null;
  const existingIds = new Set(members.map((m) => m._id || m));
  const addableUsers = eligibleUsers.filter((u) => !existingIds.has(u._id));

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/teams')}
              className="gap-1.5 -ml-2 text-slate-600"
            >
              <ArrowLeft size={15} />
              <span>All Teams</span>
            </Button>
            {deptObj && (
              <Link
                to={`/departments/${deptObj._id}`}
                className="text-xs font-medium text-primary-600 hover:underline flex items-center gap-1"
              >
                <Building2 size={13} />
                <span>{deptObj.name}</span>
              </Link>
            )}
          </div>

          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-primary-50 text-primary-600 rounded-lg">
              <Layers size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-bold text-slate-900">{team.name}</h1>
                <StatusBadge status={team.status || 'active'} />
              </div>
              <p className="text-sm text-slate-500 mt-0.5">
                {team.organization} • Created {formatDate(team.createdAt)}
              </p>
            </div>
          </div>

          {team.description && (
            <p className="text-sm text-slate-600 max-w-3xl">{team.description}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/teams/${id}/edit`)}
              className="gap-1.5"
            >
              <Edit3 size={15} />
              <span>Edit Team</span>
            </Button>
          )}
          {canManageDept && team.status !== 'archived' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmState({ type: 'archive-team' })}
              className="gap-1.5 text-amber-700 border-amber-200 hover:bg-amber-50"
            >
              <Archive size={15} />
              <span>Archive</span>
            </Button>
          )}
          {canManageDept && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmState({ type: 'delete-team' })}
              className="gap-1.5 text-red-600 border-red-200 hover:bg-red-50"
            >
              <Trash2 size={15} />
              <span>Delete</span>
            </Button>
          )}
        </div>
      </div>

      {actionError && (
        <div className="flex items-center gap-2 p-3.5 bg-red-50 text-red-700 rounded-lg border border-red-200 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
        <StatCard
          title="Department"
          value={deptObj?.name || 'Department'}
          icon={Building2}
          description={deptObj?.status === 'archived' ? 'Department archived' : 'Active department'}
        />
        <StatCard
          title="Team Leader"
          value={team.teamLead?.name || 'Unassigned'}
          icon={Crown}
          description={team.teamLead?.email || 'No team leader assigned'}
        />
        <StatCard
          title="Team Members"
          value={members.length}
          icon={Users}
          description="Unique organization members"
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Leadership Assignment */}
        <Card className="border-slate-200 bg-white lg:col-span-1 h-fit">
          <CardHeader className="border-b border-slate-100 pb-4">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Crown size={17} className="text-amber-600" />
              <span>Team Leadership</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-5 space-y-4">
            {team.teamLead ? (
              <div className="p-3 rounded-lg bg-amber-50/70 border border-amber-200/70 flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-amber-100 text-amber-800 flex items-center justify-center font-semibold uppercase text-sm">
                  {team.teamLead.name?.charAt(0) || 'L'}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900 truncate">
                    {team.teamLead.name}
                  </p>
                  <p className="text-xs text-slate-500 truncate">{team.teamLead.email}</p>
                </div>
              </div>
            ) : (
              <p className="text-sm text-slate-500">No leader currently assigned to this team.</p>
            )}

            {canAssignLead && !isArchived && (
              <form onSubmit={handleAssignLead} className="space-y-3 pt-2 border-t border-slate-100">
                <label
                  htmlFor="assign-lead-select"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-700 block"
                >
                  Assign Team Leader
                </label>
                <select
                  id="assign-lead-select"
                  value={selectedLeadId}
                  onChange={(e) => setSelectedLeadId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800"
                >
                  <option value="">Unassigned</option>
                  {eligibleUsers.map((u) => (
                    <option key={u._id} value={u._id}>
                      {u.name} ({u.email})
                    </option>
                  ))}
                </select>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busyAction === 'assign-lead'}
                  className="w-full"
                >
                  {busyAction === 'assign-lead' ? 'Updating Leader...' : 'Save Team Leader'}
                </Button>
              </form>
            )}
          </CardContent>
        </Card>

        {/* Member Management */}
        <div className="lg:col-span-2 space-y-5">
          {canEdit && !isArchived && (
            <Card className="border-slate-200 bg-white">
              <CardHeader className="pb-3">
                <CardTitle className="text-base font-semibold flex items-center gap-2">
                  <UserPlus size={17} className="text-primary-600" />
                  <span>Add Team Member</span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleAddMember} className="flex flex-col sm:flex-row gap-3">
                  <select
                    aria-label="Select organization member to add to team"
                    value={selectedMemberId}
                    onChange={(e) => setSelectedMemberId(e.target.value)}
                    className="flex-1 px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800"
                  >
                    <option value="">
                      {addableUsers.length === 0
                        ? 'All eligible organization members are already in this team'
                        : `Select a member from ${team.organization}...`}
                    </option>
                    {addableUsers.map((u) => (
                      <option key={u._id} value={u._id}>
                        {u.name} ({u.email})
                      </option>
                    ))}
                  </select>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!selectedMemberId || busyAction === 'add-member'}
                    className="gap-1.5"
                  >
                    <UserPlus size={15} />
                    <span>{busyAction === 'add-member' ? 'Adding...' : 'Add Member'}</span>
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}

          {members.length === 0 ? (
            <EmptyState
              icon={Users}
              title="No members in this team yet"
              description="Add organization members or assign a team leader to populate this team."
            />
          ) : (
            <Card className="border-slate-200 bg-white overflow-hidden">
              <CardHeader className="border-b border-slate-100 py-4">
                <CardTitle className="text-base font-semibold">
                  Team Members ({members.length})
                </CardTitle>
              </CardHeader>
              <div className="divide-y divide-slate-100">
                {members.map((member) => {
                  const mId = member._id || member;
                  const isLead = Boolean(leadId && mId === leadId);
                  return (
                    <div
                      key={mId}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-full bg-primary-100 text-primary-700 flex items-center justify-center font-semibold text-sm uppercase">
                          {member.name?.charAt(0) || 'M'}
                        </div>
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-slate-900">
                              {member.name || 'User'}
                            </span>
                            {isLead && (
                              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200">
                                Team Lead
                              </span>
                            )}
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
                              {formatRoleLabel(member.role)}
                            </span>
                          </div>
                          <p className="text-xs text-slate-500">{member.email}</p>
                        </div>
                      </div>

                      {canEdit && !isArchived && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${member.name || 'member'}`}
                          onClick={() => setConfirmState({ type: 'remove-member', member })}
                          className="text-red-600 hover:bg-red-50 gap-1 self-end sm:self-center"
                        >
                          <UserMinus size={14} />
                          <span>Remove</span>
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </Card>
          )}
        </div>
      </div>

      <ConfirmationDialog
        isOpen={Boolean(confirmState)}
        onClose={() => !confirmLoading && setConfirmState(null)}
        onConfirm={handleConfirm}
        loading={confirmLoading}
        variant={confirmState?.type === 'archive-team' ? 'primary' : 'destructive'}
        title={
          confirmState?.type === 'remove-member'
            ? `Remove ${confirmState?.member?.name || 'member'} from ${team.name}?`
            : confirmState?.type === 'archive-team'
              ? `Archive "${team.name}"?`
              : `Delete "${team.name}"?`
        }
        description={
          confirmState?.type === 'remove-member'
            ? 'The user will be removed from this team without affecting their organization account. If they are currently Team Lead, leadership will be cleared.'
            : confirmState?.type === 'archive-team'
              ? 'Archiving preserves team records cleanly.'
              : 'Deleting removes this team record while keeping all user accounts intact.'
        }
        confirmText={
          confirmState?.type === 'archive-team'
            ? 'Archive Team'
            : confirmState?.type === 'remove-member'
              ? 'Remove Member'
              : 'Delete Team'
        }
      />
    </div>
  );
}
