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
  Plus,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  archiveDepartment,
  assignDepartmentMember,
  deleteDepartment,
  getDepartment,
  getEligibleOrganizationMembers,
  removeDepartmentMember,
} from '../../services/departmentService';
import { deleteTeam } from '../../services/teamService';
import {
  canDeleteDepartment,
  canManageDepartment,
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

export default function DepartmentDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();

  const [department, setDepartment] = useState(null);
  const [eligibleUsers, setEligibleUsers] = useState([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [activeTab, setActiveTab] = useState('teams');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [assigning, setAssigning] = useState(false);

  const [confirmState, setConfirmState] = useState(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const refreshDetail = useCallback(async () => {
    setError('');
    try {
      const [deptRes, eligibleRes] = await Promise.all([
        getDepartment(id),
        getEligibleOrganizationMembers().catch(() => ({ data: [] })),
      ]);
      setDepartment(deptRes.data);
      setEligibleUsers(eligibleRes?.data || []);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load department details.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const [deptRes, eligibleRes] = await Promise.all([
          getDepartment(id),
          getEligibleOrganizationMembers().catch(() => ({ data: [] })),
        ]);
        if (!mounted) return;
        setDepartment(deptRes.data);
        setEligibleUsers(eligibleRes?.data || []);
      } catch (err) {
        if (mounted) {
          setError(err.response?.data?.message || 'Failed to load department details.');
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

  const handleAssignMember = async (e) => {
    e.preventDefault();
    if (!selectedUserId) return;
    setAssigning(true);
    setActionError('');
    try {
      await assignDepartmentMember(id, selectedUserId);
      setSelectedUserId('');
      await refreshDetail();
    } catch (err) {
      setActionError(err.response?.data?.message || 'Could not assign member to department.');
    } finally {
      setAssigning(false);
    }
  };

  const handleConfirmedAction = async () => {
    if (!confirmState) return;
    setConfirmLoading(true);
    setActionError('');
    try {
      if (confirmState.type === 'archive-dept') {
        await archiveDepartment(id);
        setConfirmState(null);
        await refreshDetail();
      } else if (confirmState.type === 'delete-dept') {
        await deleteDepartment(id, { force: Boolean(confirmState.force) });
        navigate('/departments');
      } else if (confirmState.type === 'remove-member') {
        await removeDepartmentMember(id, confirmState.member._id);
        setConfirmState(null);
        await refreshDetail();
      } else if (confirmState.type === 'delete-team') {
        await deleteTeam(confirmState.team._id);
        setConfirmState(null);
        await refreshDetail();
      } else if (confirmState.type === 'archive-team') {
        await deleteTeam(confirmState.team._id, { mode: 'archive' });
        setConfirmState(null);
        await refreshDetail();
      }
    } catch (err) {
      if (err.response?.status === 409 && confirmState.type === 'delete-dept' && !confirmState.force) {
        const deps = err.response?.data?.data || {};
        setConfirmState({
          type: 'delete-dept',
          force: true,
          dependencyNote: `Department contains ${deps.teamCount || 0} team(s) and ${deps.knowledgeBaseCount || 0} knowledge base reference(s). Proceed with force delete?`,
        });
      } else {
        setActionError(err.response?.data?.message || 'Action failed.');
        setConfirmState(null);
      }
    } finally {
      setConfirmLoading(false);
    }
  };

  if (loading) {
    return <LoadingSpinner message="Loading department workspace..." />;
  }

  if (error || !department) {
    return (
      <div className="max-w-3xl mx-auto py-12 space-y-4">
        <div className="p-6 bg-red-50 border border-red-200 rounded-xl text-red-700 flex items-center gap-3">
          <AlertCircle size={20} className="shrink-0" />
          <p className="text-sm font-medium">{error || 'Department not found.'}</p>
        </div>
        <Button variant="outline" onClick={() => navigate('/departments')} className="gap-2">
          <ArrowLeft size={16} />
          Back to Departments
        </Button>
      </div>
    );
  }

  const canManage = canManageDepartment(user, department);
  const canDelete = canDeleteDepartment(user, department);
  const isArchived = department.status === 'archived';
  const teams = department.teams || [];
  const members = department.members || [];
  const existingMemberIds = new Set(members.map((m) => m._id));
  const assignableUsers = eligibleUsers.filter((u) => !existingMemberIds.has(u._id));

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate('/departments')}
            className="gap-1.5 -ml-2 text-slate-600"
          >
            <ArrowLeft size={15} />
            <span>Back to Departments</span>
          </Button>

          <div className="flex flex-wrap items-center gap-3">
            <div className="p-2.5 bg-primary-50 text-primary-600 rounded-lg">
              <Building2 size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-bold text-slate-900">{department.name}</h1>
                <StatusBadge status={department.status || 'active'} />
              </div>
              <p className="text-sm text-slate-500 mt-0.5">
                {department.organization} • Created {formatDate(department.createdAt)}
              </p>
            </div>
          </div>
          {department.description && (
            <p className="text-sm text-slate-600 max-w-3xl">{department.description}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage && !isArchived && (
            <Button
              onClick={() => navigate(`/departments/${id}/teams/create`)}
              className="gap-1.5"
              size="sm"
            >
              <Plus size={15} />
              <span>Create Team</span>
            </Button>
          )}
          {canManage && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/departments/${id}/edit`)}
              className="gap-1.5"
            >
              <Edit3 size={15} />
              <span>Edit</span>
            </Button>
          )}
          {canDelete && !isArchived && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmState({ type: 'archive-dept' })}
              className="gap-1.5 text-amber-700 border-amber-200 hover:bg-amber-50"
            >
              <Archive size={15} />
              <span>Archive</span>
            </Button>
          )}
          {canDelete && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmState({ type: 'delete-dept', force: false })}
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
          title="Department Head"
          value={department.departmentHead?.name || 'Unassigned'}
          icon={Crown}
          description={department.departmentHead?.email || 'Assign via Edit Department'}
        />
        <StatCard
          title="Teams"
          value={department.stats?.teamCount ?? teams.filter((t) => t.status === 'active').length}
          icon={Layers}
          description={`${teams.length} total team(s)`}
        />
        <StatCard
          title="Members"
          value={members.length}
          icon={Users}
          description="Deduplicated across department & teams"
        />
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200">
        <button
          type="button"
          onClick={() => setActiveTab('teams')}
          className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'teams'
              ? 'border-primary-600 text-primary-600'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          Teams ({teams.length})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('members')}
          className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'members'
              ? 'border-primary-600 text-primary-600'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          Members ({members.length})
        </button>
      </div>

      {activeTab === 'teams' ? (
        teams.length === 0 ? (
          <EmptyState
            icon={Layers}
            title="No teams in this department yet"
            description="Create a team inside this department and assign a team lead and members."
            actionLabel={canManage && !isArchived ? 'Create Team' : undefined}
            onAction={
              canManage && !isArchived
                ? () => navigate(`/departments/${id}/teams/create`)
                : undefined
            }
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {teams.map((team) => (
              <Card key={team._id} className="border-slate-200 bg-white flex flex-col justify-between">
                <CardContent className="p-5 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      to={`/teams/${team._id}`}
                      className="font-semibold text-slate-900 hover:text-primary-600 transition-colors"
                    >
                      {team.name}
                    </Link>
                    <StatusBadge status={team.status || 'active'} />
                  </div>
                  <p className="text-xs text-slate-600 line-clamp-2 min-h-[2rem]">
                    {team.description || 'No description provided.'}
                  </p>
                  <div className="pt-2 border-t border-slate-100 text-xs space-y-1.5 text-slate-600">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Team Lead</span>
                      <span className="font-medium text-slate-800">
                        {team.teamLead?.name || 'Unassigned'}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Members</span>
                      <span className="font-medium text-slate-800">
                        {Array.isArray(team.members) ? team.members.length : 0}
                      </span>
                    </div>
                  </div>
                </CardContent>
                <div className="px-5 py-3 bg-slate-50/70 border-t border-slate-100 flex items-center justify-between">
                  <Link
                    to={`/teams/${team._id}`}
                    className="text-xs font-medium text-primary-600 hover:text-primary-700"
                  >
                    Manage Team →
                  </Link>
                  {canManage && (
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit team ${team.name}`}
                        onClick={() => navigate(`/teams/${team._id}/edit`)}
                        className="h-7 px-2"
                      >
                        <Edit3 size={13} />
                      </Button>
                      {team.status !== 'archived' && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Archive team ${team.name}`}
                          onClick={() => setConfirmState({ type: 'archive-team', team })}
                          className="h-7 px-2 text-amber-600"
                        >
                          <Archive size={13} />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete team ${team.name}`}
                        onClick={() => setConfirmState({ type: 'delete-team', team })}
                        className="h-7 px-2 text-red-600"
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )
      ) : (
        <div className="space-y-5">
          {canManage && !isArchived && (
            <Card className="border-slate-200 bg-white">
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <UserPlus size={16} className="text-primary-600" />
                  <span>Assign Organization Member to Department</span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleAssignMember} className="flex flex-col sm:flex-row gap-3">
                  <select
                    aria-label="Select organization member to assign"
                    value={selectedUserId}
                    onChange={(e) => setSelectedUserId(e.target.value)}
                    className="flex-1 px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800"
                  >
                    <option value="">Select a member from {department.organization}...</option>
                    {assignableUsers.map((u) => (
                      <option key={u._id} value={u._id}>
                        {u.name} ({u.email})
                      </option>
                    ))}
                  </select>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!selectedUserId || assigning}
                    className="gap-1.5"
                  >
                    <UserPlus size={15} />
                    <span>{assigning ? 'Assigning...' : 'Assign Member'}</span>
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}

          {members.length === 0 ? (
            <EmptyState
              icon={Users}
              title="No members assigned to this department"
              description="Assign organization members or create teams with members inside this department."
            />
          ) : (
            <Card className="border-slate-200 bg-white overflow-hidden">
              <div className="divide-y divide-slate-100">
                {members.map((member) => (
                  <div
                    key={member._id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-primary-100 text-primary-700 flex items-center justify-center text-sm font-semibold uppercase">
                        {member.name?.charAt(0) || 'U'}
                      </div>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-slate-900 text-sm">{member.name}</span>
                          {member.isDepartmentHead && (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200">
                              Department Head
                            </span>
                          )}
                          <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
                            {formatRoleLabel(member.role)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500">{member.email}</p>
                        {Array.isArray(member.teams) && member.teams.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 mt-1.5">
                            {member.teams.map((t) => (
                              <Link
                                key={t._id}
                                to={`/teams/${t._id}`}
                                className="px-2 py-0.5 rounded-md text-xs bg-primary-50 text-primary-700 hover:bg-primary-100"
                              >
                                {t.name}
                                {t.isLead ? ' (Lead)' : ''}
                              </Link>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {canManage && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmState({ type: 'remove-member', member })}
                        className="text-red-600 hover:bg-red-50 self-end sm:self-center"
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      )}

      <ConfirmationDialog
        isOpen={Boolean(confirmState)}
        onClose={() => !confirmLoading && setConfirmState(null)}
        onConfirm={handleConfirmedAction}
        loading={confirmLoading}
        variant={
          confirmState?.type === 'archive-dept' || confirmState?.type === 'archive-team'
            ? 'primary'
            : 'destructive'
        }
        title={
          confirmState?.type === 'archive-dept'
            ? `Archive "${department.name}"?`
            : confirmState?.type === 'delete-dept'
              ? confirmState?.force
                ? `Force delete "${department.name}"?`
                : `Delete "${department.name}"?`
              : confirmState?.type === 'remove-member'
                ? `Remove ${confirmState?.member?.name} from ${department.name}?`
                : confirmState?.type === 'archive-team'
                  ? `Archive team "${confirmState?.team?.name}"?`
                  : `Delete team "${confirmState?.team?.name}"?`
        }
        description={
          confirmState?.dependencyNote ||
          (confirmState?.type === 'archive-dept'
            ? 'Archiving preserves historical data and archives active child teams cleanly.'
            : confirmState?.type === 'remove-member'
              ? 'This removes the member from this department and its teams without deleting their organization account.'
              : 'Please confirm this action. User and organization accounts remain intact.')
        }
        confirmText={
          confirmState?.force
            ? 'Force Delete'
            : confirmState?.type?.startsWith('archive')
              ? 'Archive'
              : 'Confirm'
        }
      />
    </div>
  );
}
