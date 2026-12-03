import { Routes, RouterModule } from '@angular/router';

import { HomeComponent } from './home/home.component';
import { EditorComponent } from './editor/editor.component';
import { ViewComponent } from './view/view.component';

const appRoutes: Routes = [
    { path: '', redirectTo: 'editor', pathMatch: 'full' },
    { path: 'editor', component: EditorComponent },
    { path: 'view', component: ViewComponent },
    { path: 'home', component: HomeComponent },
    { path: 'home/:viewName', component: HomeComponent },
    { path: '**', redirectTo: 'editor' }
];

export const routing = RouterModule.forRoot(appRoutes, {});
