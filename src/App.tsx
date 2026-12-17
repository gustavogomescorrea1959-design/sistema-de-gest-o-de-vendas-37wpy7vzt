import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { Toaster } from '@/components/ui/toaster'
import { Toaster as Sonner } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthProvider } from '@/hooks/use-auth'
import { ProtectedRoute, AdminRoute, ModuleRoute } from '@/components/ProtectedRoute'

import Index from './pages/Index'
import Dashboard from './pages/Dashboard'
import VendasDiarias from './pages/VendasDiarias'
import Metas from './pages/Metas'
import Historico from './pages/Historico'
import { Produtos } from './pages/Produtos'
import Usuarios from './pages/Usuarios'
import NotFound from './pages/NotFound'
import Layout from './components/Layout'

const App = () => (
  <BrowserRouter>
    <AuthProvider>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Index />} />

            <Route element={<ProtectedRoute />}>
              <Route element={<ModuleRoute moduleId="dashboard" moduleName="Dashboard" />}>
                <Route path="/dashboard" element={<Dashboard />} />
              </Route>
              <Route
                element={<ModuleRoute moduleId="vendas-diarias" moduleName="Vendas Diárias" />}
              >
                <Route path="/vendas-diarias" element={<VendasDiarias />} />
              </Route>
              <Route element={<ModuleRoute moduleId="metas" moduleName="Metas" />}>
                <Route path="/metas" element={<Metas />} />
              </Route>
              <Route element={<ModuleRoute moduleId="historico" moduleName="Histórico" />}>
                <Route path="/historico" element={<Historico />} />
              </Route>
              <Route element={<ModuleRoute moduleId="produtos" moduleName="Produtos" />}>
                <Route path="/produtos" element={<Produtos />} />
              </Route>
            </Route>

            <Route element={<AdminRoute />}>
              <Route path="/usuarios" element={<Usuarios />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </TooltipProvider>
    </AuthProvider>
  </BrowserRouter>
)

export default App
