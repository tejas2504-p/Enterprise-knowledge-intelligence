import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Archive,
  Building2,
  Crown,
  Edit3,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Users,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getDepartments } from '../../services/departmentService';
import { deleteTeam, getTeams } from '../../services/teamService';
import {
  canManageDepartment,
  canManageTeam,
  isAdminRole,
} from '../../utils/permissions';
import { StatusBadge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card, CardContent } from '../../components/ui/Card';
import { ConfirmationDialog } from '../../components/ui/ConfirmationDialog';
import { EmptyState } from '../../components/ui/EmptyState';
import { CardSkeleton, StatsSkeleton } from '../../components/ui/LoadingState';
import { StatCard } from '../../components/ui/StatCard';

export default function Teams() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [teams, setTeams] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');

  const [searchTerm, setSearchTerm] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('active');

  const [confirmState, setConfirmState] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async (statusVal = statusFilter) => {
    setError('');
    try {
      const [teamsRes, deptsRes] = await Promise.all([
        getTeams({ status: statusVal }),
        getDepartments({ status: 'all' }).catch(() => ({ data: [] })),
      ]);
      setTeams(teamsRes.data || []);
      setDepartments(deptsRes.data || []);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load teams. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const [teamsRes, deptsRes] = await Promise.all([
          getTeams({ status: statusFilter }),
          getDepartments({ status: 'all' }).catch(() => ({ data: [] })),
        ]);
        if (!mounted) return;
        setTeams(teamsRes.data || []);
        setDepartments(deptsRes.data || []);
        setError('');
      } catch (err) {
        if (mounted) {
          setError(err.response?.data?.message || 'Failed to load teams. Please try again.');
        }
      } finally {
        if (mounted) setLoading(false);
      }
    };
    init();
    return () => {
      mounted = false;
    };
  }, [statusFilter]);

  const canCreateAnyTeam = useMemo(() => {
    if (isAdminRole(user)) return departments.some((d) => (d.status || 'active') === 'active') || departments.length === 0;
    return departments.some((d) => (d.status || 'active') === 'active' && canManageDepartment(user, d));
  }, [departments, user]);

  const filteredTeams = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return teams.filter((team) => {
      const deptId = team.department?._id || team.department;
      if (departmentFilter !== 'all' && deptId !== departmentFilter) return false;
      if (!q) return true;
      return (
        (team.name || '').toLowerCase().includes(q) ||
        (team.description || '').toLowerCase().includes(q) ||
        (team.department?.name || '').toLowerCase().includes(q) ||
        (team.teamLead?.name || '').toLowerCase().includes(q)
      );
    });
  }, [teams, searchTerm, departmentFilter]);

  const stats = useMemo(() => {
    const activeCount = teams.filter((t) => (t.status || 'active') === 'active').length;
    const totalMembers = teams.reduce(
      (sum, t) => sum + (Array.isArray(t.members) ? t.members.length : 0),
      0
    );
    const leadsCount = teams.filter((t) => Boolean(t.teamLead)).length;
    return { activeCount, totalMembers, leadsCount };
  }, [teams]);

  const handleConfirm = async () => {
    if (!confirmState) return;
    setSubmitting(true);
    setActionError('');
    try {
      if (confirmState.type === 'archive') {
        await deleteTeam(confirmState.team._id, { mode: 'archive' });
      } else {
        await deleteTeam(confirmState.team._id);
      }
      setConfirmState(null);
      setLoading(true);
      await loadData(statusFilter);
    } catch (err) {
      setActionError(err.response?.data?.message || 'Team action failed.');
      setConfirmState(null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
            Teams
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Organize squads, assign team leaders, and manage department memberships cleanly.
          </p>
        </div>

        <div className="flex items-center gap-3 w-full md:w-auto justify-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setLoading(true);
              loadData(statusFilter);
            }}
            disabled={loading}
            className="gap-1.5"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            <span>Refresh</span>
          </Button>
          {canCreateAnyTeam && (
            <Button onClick={() => navigate('/teams/create')} className="gap-2 shadow-sm">
              <Plus size={18} />
              <span>Create Team</span>
            </Button>
          )}
        </div>
      </div>

      {/* Stats */}
      {loading && teams.length === 0 ? (
        <StatsSkeleton count={3} />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
          <StatCard
            title="Active Teams"
            value={stats.activeCount}
            icon={Layers}
            description={user?.organization || 'Current organization'}
          />
          <StatCard
            title="Team Memberships"
            value={stats.totalMembers}
            icon={Users}
            description="Total assignments across teams"
          />
          <StatCard
            title="Team Leads Assigned"
            value={stats.leadsCount}
            icon={Crown}
            description="Teams with active leaders"
          />
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4 bg-white p-4 rounded-xl border border-slate-200/80 shadow-sm">
        <div className="relative flex-1 max-w-md">
          <Search
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
            size={18}
          />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search teams, department, or leader..."
            className="w-full pl-10 pr-4 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 bg-slate-50/50 transition-all"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Filter by department"
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-700 cursor-pointer"
          >
            <option value="all">All Departments</option>
            {departments.map((d) => (
              <option key={d._id} value={d._id}>
                {d.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter team status"
            value={statusFilter}
            onChange={(e) => {
              setLoading(true);
              setStatusFilter(e.target.value);
            }}
            className="text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-700 cursor-pointer"
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">All Status</option>
          </select>
        </div>
      </div>

      {/* Errors */}
      {(error || actionError) && (
        <div className="flex items-center justify-between p-4 bg-red-50 text-red-700 rounded-xl border border-red-200">
          <div className="flex items-center gap-3">
            <AlertCircle size={20} className="shrink-0" />
            <p className="text-sm font-medium">{error || actionError}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setActionError('');
              setLoading(true);
              loadData(statusFilter);
            }}
            className="border-red-300 text-red-700 hover:bg-red-100"
          >
            Retry
          </Button>
        </div>
      )}

      {/* List */}
      {loading ? (
        <CardSkeleton count={6} />
      ) : filteredTeams.length === 0 ? (
        <EmptyState
          icon={Layers}
          title={searchTerm || departmentFilter !== 'all' ? 'No matching teams' : 'No teams created yet'}
          description={
            searchTerm || departmentFilter !== 'all'
              ? 'No teams match your current search or department filter.'
              : 'Create a team inside an active department to collaborate with assigned leaders and members.'
          }
          actionLabel={!searchTerm && canCreateAnyTeam ? 'Create Team' : undefined}
          onAction={!searchTerm && canCreateAnyTeam ? () => navigate('/teams/create') : undefined}
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredTeams.map((team) => {
            const deptObj =
              typeof team.department === 'object'
                ? team.department
                : departments.find((d) => d._id === team.department);
            const canEdit = canManageTeam(user, team, deptObj);
            const canRemove = deptObj ? canManageDepartment(user, deptObj) : isAdminRole(user);

            return (
              <Card
                key={team._id}
                className="flex flex-col justify-between border-slate-200 hover:border-primary-300 transition-all shadow-sm bg-white"
              >
                <CardContent className="p-6 space-y-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link
                        to={`/teams/${team._id}`}
                        className="font-semibold text-slate-900 hover:text-primary-600 transition-colors block truncate"
                      >
                        {team.name}
                      </Link>
                      {deptObj && (
                        <Link
                          to={`/departments/${deptObj._id}`}
                          className="inline-flex items-center gap-1 text-xs text-primary-600 hover:text-primary-700 mt-0.5"
                        >
                          <Building2 size={12} />
                          <span>{deptObj.name}</span>
                        </Link>
                      )}
                    </div>
                    <StatusBadge status={team.status || 'active'} />
                  </div>

                  <p className="text-sm text-slate-600 line-clamp-2 min-h-[2.5rem]">
                    {team.description || 'No description provided for this team.'}
                  </p>

                  <div className="pt-2 border-t border-slate-100 text-xs space-y-2 text-slate-600">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Team Lead</span>
                      <span className="font-medium text-slate-800 truncate max-w-[160px]">
                        {team.teamLead?.name || 'Unassigned'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Members</span>
                      <span className="font-medium text-slate-800">
                        {Array.isArray(team.members) ? team.members.length : 0}
                      </span>
                    </div>
                  </div>
                </CardContent>

                <div className="px-6 py-3 bg-slate-50/70 border-t border-slate-100 flex items-center justify-between rounded-b-lg">
                  <Link
                    to={`/teams/${team._id}`}
                    className="text-xs font-medium text-primary-600 hover:text-primary-700"
                  >
                    View Team →
                  </Link>
                  <div className="flex items-center gap-1">
                    {canEdit && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit ${team.name}`}
                        onClick={() => navigate(`/teams/${team._id}/edit`)}
                        className="h-8 px-2"
                      >
                        <Edit3 size={14} />
                      </Button>
                    )}
                    {canRemove && team.status !== 'archived' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Archive ${team.name}`}
                        onClick={() => setConfirmState({ type: 'archive', team })}
                        className="h-8 px-2 text-amber-600 hover:bg-amber-50"
                      >
                        <Archive size={14} />
                      </Button>
                    )}
                    {canRemove && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete ${team.name}`}
                        onClick={() => setConfirmState({ type: 'delete', team })}
                        className="h-8 px-2 text-red-600 hover:bg-red-50"
                      >
                        <Trash2 size={14} />
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmationDialog
        isOpen={Boolean(confirmState)}
        onClose={() => !submitting && setConfirmState(null)}
        onConfirm={handleConfirm}
        loading={submitting}
        variant={confirmState?.type === 'archive' ? 'primary' : 'destructive'}
        title={
          confirmState?.type === 'archive'
            ? `Archive "${confirmState?.team?.name}"?`
            : `Delete "${confirmState?.team?.name}"?`
        }
        description={
          confirmState?.type === 'archive'
            ? 'Archiving preserves historical membership context cleanly.'
            : 'Deleting this team removes the team grouping only; member user accounts remain untouched.'
        }
        confirmText={confirmState?.type === 'archive' ? 'Archive Team' : 'Delete Team'}
      />
    </div>
  );
}
